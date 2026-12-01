import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  MirrorError,
  describeMirrorPlan,
  emptyState,
  planMirror,
  type MirrorState,
  type MirrorStep,
} from "../content/mirror-plan";

function state(partial: {
  category?: string[];
  tag?: string[];
  post?: Array<[string, Record<string, unknown>?]>;
  newsletter?: string[];
  project?: string[];
  postTag?: Array<[string, string]>;
  issueTag?: Array<[string, string]>;
  projectPost?: Array<[string, string]>;
}): MirrorState {
  const result = emptyState();
  for (const slug of partial.category ?? []) result.items.category.push({ slug, fields: { name: slug } });
  for (const slug of partial.tag ?? []) result.items.tag.push({ slug, fields: { name: slug } });
  for (const [slug, fields] of partial.post ?? []) result.items.post.push({ slug, fields: fields ?? { title: slug } });
  for (const slug of partial.newsletter ?? []) result.items.newsletter.push({ slug, fields: { title: slug } });
  for (const slug of partial.project ?? []) result.items.project.push({ slug, fields: { title: slug } });
  for (const [parent, child] of partial.postTag ?? []) result.links.postTag.push({ parent, child });
  for (const [parent, child] of partial.issueTag ?? []) result.links.issueTag.push({ parent, child });
  for (const [parent, child] of partial.projectPost ?? []) result.links.projectPost.push({ parent, child });
  return result;
}

const labels = (steps: MirrorStep[]): string[] =>
  steps.map((step) =>
    step.type === "create-link" || step.type === "delete-link"
      ? `${step.type} ${step.link} ${step.parent}>${step.child}`
      : `${step.type} ${step.kind} ${step.slug}`,
  );

describe("mirror plan guards", () => {
  it("refuses an empty folder, even when the database is empty too", () => {
    assert.throws(() => planMirror(emptyState(), state({ post: [["a"]] })), /no items/);
    assert.throws(() => planMirror(emptyState(), emptyState()), MirrorError);
  });

  it("refuses duplicate items and duplicate links on either side", () => {
    assert.throws(() => planMirror(state({ post: [["a"], ["a"]] }), emptyState()), /The content folder lists the post "a" more than once/);
    assert.throws(() => planMirror(state({ post: [["a"]] }), state({ tag: ["t", "t"] })), /The database lists the tag "t" more than once/);
    assert.throws(
      () => planMirror(state({ post: [["a"]], tag: ["t"], postTag: [["a", "t"], ["a", "t"]] }), emptyState()),
      /more than once/,
    );
  });

  it("refuses a link whose ends are not in the folder", () => {
    assert.throws(() => planMirror(state({ post: [["a"]], postTag: [["a", "ghost"]] }), emptyState()), /tag "ghost"/);
    assert.throws(() => planMirror(state({ tag: ["t"], postTag: [["ghost", "t"]] }), emptyState()), /post "ghost"/);
  });
});

describe("mirror plan steps", () => {
  it("has nothing to do when the database already matches", () => {
    const both = () => state({ category: ["c"], tag: ["t"], post: [["a"]], postTag: [["a", "t"]] });
    const plan = planMirror(both(), both());
    assert.deepEqual(plan.steps, []);
    assert.equal(plan.changed, false);
    assert.deepEqual(describeMirrorPlan(plan), ["Nothing to do: the database already matches the content folder."]);
  });

  it("creates everything on an empty database, parents first, links last", () => {
    const plan = planMirror(
      state({
        category: ["c"],
        tag: ["t"],
        post: [["a"]],
        newsletter: ["1"],
        project: ["p"],
        postTag: [["a", "t"]],
        issueTag: [["1", "t"]],
        projectPost: [["p", "a"]],
      }),
      emptyState(),
    );
    assert.deepEqual(labels(plan.steps), [
      "create category c",
      "create tag t",
      "create post a",
      "create newsletter 1",
      "create project p",
      "create-link postTag a>t",
      "create-link issueTag 1>t",
      "create-link projectPost p>a",
    ]);
    assert.deepEqual(plan.counts, { create: 5, update: 0, delete: 0, createLink: 3, deleteLink: 0 });
  });

  it("deletes what the folder lacks, children first: project, newsletter, post, tag, category", () => {
    const plan = planMirror(
      state({ post: [["keep"]] }),
      state({ category: ["c"], tag: ["t"], post: [["keep"], ["old"]], newsletter: ["9"], project: ["p"] }),
    );
    assert.deepEqual(labels(plan.steps), [
      "delete project p",
      "delete newsletter 9",
      "delete post old",
      "delete tag t",
      "delete category c",
    ]);
  });

  it("lists only the fields that changed and lets the file win", () => {
    const plan = planMirror(
      state({ post: [["a", { title: "New", body: "same", views: undefined }]] }),
      state({ post: [["a", { title: "Old", body: "same", views: 99 }]] }),
    );
    assert.deepEqual(plan.steps, [{ type: "update", kind: "post", slug: "a", changedFields: ["title"] }]);
  });

  it("ignores key order, dates by value and columns the folder does not control", () => {
    const folder = state({ post: [["a", { meta: { b: 1, a: [1, 2] }, at: new Date("2026-01-02T00:00:00Z") }]] });
    const database = state({
      post: [["a", { at: new Date("2026-01-02T00:00:00Z"), meta: { a: [1, 2], b: 1 }, views: 5, id: "x" }]],
    });
    assert.equal(planMirror(folder, database).changed, false);
  });

  it("treats a field missing in the database as changed", () => {
    const plan = planMirror(state({ post: [["a", { title: "T", extra: "x" }]] }), state({ post: [["a", { title: "T" }]] }));
    assert.deepEqual(plan.steps, [{ type: "update", kind: "post", slug: "a", changedFields: ["extra"] }]);
  });

  it("unlinks only when both ends survive; a deleted end's links go with it", () => {
    const plan = planMirror(
      state({ tag: ["t1"], post: [["a"]], postTag: [["a", "t1"]] }),
      state({ tag: ["t1", "t2"], post: [["a"], ["b"]], postTag: [["a", "t1"], ["a", "t2"], ["b", "t1"]] }),
    );
    // a -> t2: t2 is deleted; b -> t1: b is deleted. The database cascades both.
    assert.deepEqual(labels(plan.steps), ["delete post b", "delete tag t2"]);

    const swap = planMirror(
      state({ tag: ["t1", "t2"], post: [["a"]], postTag: [["a", "t2"]] }),
      state({ tag: ["t1", "t2"], post: [["a"]], postTag: [["a", "t1"]] }),
    );
    assert.deepEqual(labels(swap.steps), ["delete-link postTag a>t1", "create-link postTag a>t2"]);
  });

  it("orders the whole plan: unlink, delete items, create or update, delete taxonomy, link", () => {
    const plan = planMirror(
      state({ tag: ["t"], post: [["a", { title: "New" }], ["n"]], postTag: [["a", "t"]] }),
      state({ tag: ["t", "gone"], post: [["a", { title: "Old" }], ["x"]], postTag: [["a", "gone"]] }),
    );
    assert.deepEqual(labels(plan.steps), [
      "delete post x",
      "update post a",
      "create post n",
      "delete tag gone",
      "create-link postTag a>t",
    ]);
  });

  it("moves a post to another category before the old category is deleted", () => {
    const plan = planMirror(
      state({ category: ["c2"], post: [["a", { categorySlug: "c2" }]] }),
      state({ category: ["c1", "c2"], post: [["a", { categorySlug: "c1" }]] }),
    );
    assert.deepEqual(labels(plan.steps), ["update post a", "delete category c1"]);
  });

  it("gives the same plan whatever the input order, with numeric slugs in natural order", () => {
    const forward = planMirror(state({ newsletter: ["2", "10", "1"] }), emptyState());
    const backward = planMirror(state({ newsletter: ["1", "10", "2"] }), emptyState());
    assert.deepEqual(forward.steps, backward.steps);
    assert.deepEqual(labels(forward.steps), ["create newsletter 1", "create newsletter 2", "create newsletter 10"]);
  });
});

describe("mirror plan description", () => {
  it("prints one line per step and a summary", () => {
    const plan = planMirror(
      state({ tag: ["t"], post: [["a", { title: "New" }]], postTag: [["a", "t"]] }),
      state({ tag: ["t"], post: [["a", { title: "Old" }], ["old"]] }),
    );
    assert.deepEqual(describeMirrorPlan(plan), [
      "delete post old",
      "update post a (title)",
      "link postTag: a -> t",
      "0 to create, 1 to update, 1 to delete, 1 links to add, 0 links to remove.",
    ]);
  });
});
