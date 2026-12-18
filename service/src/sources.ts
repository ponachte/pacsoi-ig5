import * as Schemas from "./schemas.js";

export type Source = {
  value: string;
  type: "graphql";
  context: { schema: string; context: typeof Schemas.CONTEXT };
};

// One GraphQL-LD source per pod slice; both Incremunica and the Comunica
// snapshot engine accept this shape.
export function source(baseUrl: string, slice: string, schema: string): Source {
  return {
    value: `${baseUrl}/slices/${encodeURIComponent(slice)}/query`,
    type: "graphql",
    context: { schema, context: Schemas.CONTEXT },
  };
}
