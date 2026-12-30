// Live queries for the screens. `useQuery` throws a query's error, and nothing here catches it: a conversation that
// went away while open (deleted by a colleague, or its only message, a scheduled one, canceled or edited) closed the
// app. A query that fails keeps the last answer instead, or is `undefined` like one still loading; a screen that tells
// them apart reads `useQuerySnapshot`.
import { useQuerySnapshot } from "@freecorps/ember-react-native";

type Query = Parameters<typeof useQuerySnapshot>[0];

export function useLive<Q extends Query>(...args: Parameters<typeof useQuerySnapshot<Q>>): Q["_returnType"] | undefined {
  return useQuerySnapshot<Q>(...args).value;
}
