import { expect, test } from "vitest";
import { z } from "zod";
import {
  auditArguments,
  declaredFields,
  pickValues,
} from "../src/arguments.ts";

const schema = z.object({ id: z.string(), text: z.string().optional() });

test("reads the declared names from a schema", () => {
  expect(declaredFields(schema)).toEqual(["id", "text"]);
});

test("names declared arguments and only counts the rest", () => {
  const audited = auditArguments(
    { text: "private", id: "a1", "Jane Doe is ill": 1 },
    ["id", "text"],
  );
  expect(audited).toEqual({
    fields: ["id", "text"],
    values: {},
    undeclared: 1,
  });
});

test.each([undefined, null, "text", ["a"], 4])(
  "accepts arguments that are not an object: %j",
  (supplied) => {
    expect(auditArguments(supplied, ["id"])).toEqual({
      fields: [],
      values: {},
      undeclared: 0,
    });
  },
);

test("keeps only loggable values that were supplied", () => {
  expect(pickValues({ id: "a1", text: "private" }, ["id", "limit"])).toEqual({
    id: "a1",
  });
});
