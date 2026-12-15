/**
 * The board tools (docs/design/board.md §7), group `board`: hidden (tools/groups.ts `HIDDEN_GROUPS`), so they are
 * offered only in a board's own chat (the loop adds the group when the session's chat has a `board_id`), never listed
 * in the group list every prompt carries, never picked by keyword and never loadable elsewhere. A model in another
 * chat that writes one of their names is refused by `runBoardTool`, which checks the session's board itself.
 *
 * Descriptions stay short (a test holds them under 220 characters); the how-to is the `board` guide, read with
 * `board_read_tool(guide=true)`.
 */

import { type Tool } from "@earendil-works/pi-ai";
import { Type } from "typebox";

const cardRefs = Type.Array(Type.String(), { description: 'Cards ("c3") or as names.' });

export const boardTools: Tool[] = [
  {
    name: "board_read_tool",
    description:
      "Read this chat's board: no arguments gives the outline (a line per card). cards reads cards whole. guide=true: how to work on a board, read before your first board_edit_tool.",
    parameters: Type.Object({
      cards: Type.Optional(Type.Array(Type.String(), { description: 'Cards to read whole, e.g. ["c3", "c7"] (at most 10).' })),
      contains: Type.Optional(Type.String({ description: "Only cards whose text has all these words." })),
      offset: Type.Optional(Type.Number({ description: "Where the next page of the outline starts." })),
      guide: Type.Optional(Type.Boolean({ description: "Return the board how-to instead." })),
    }),
  },
  {
    name: "board_edit_tool",
    description:
      "Change this chat's board: up to 12 ops, all or nothing. Rye places cards; give no positions. Change the user's cards only when they point at them.",
    parameters: Type.Object({
      ops: Type.Array(
        Type.Object({
          op: Type.Union([Type.Literal("add"), Type.Literal("update"), Type.Literal("remove"), Type.Literal("link"), Type.Literal("unlink")]),
          card: Type.Optional(Type.String({ description: 'update/remove: the card ("c7").' })),
          kind: Type.Optional(Type.String({ description: "add: note | text (a heading) | result | chart | link. link: arrow | source." })),
          title: Type.Optional(Type.String()),
          body: Type.Optional(Type.String({ description: "Markdown." })),
          question: Type.Optional(Type.Boolean()),
          answered: Type.Optional(Type.Boolean()),
          ruled_out: Type.Optional(Type.Boolean()),
          claim: Type.Optional(Type.Boolean()),
          as: Type.Optional(Type.String({ description: "add: a name later ops in this call can use." })),
          sources: Type.Optional(cardRefs),
          answers: Type.Optional(cardRefs),
          draws: Type.Optional(cardRefs),
          label: Type.Optional(Type.String({ description: "link: a few words on the arrow." })),
          result_id: Type.Optional(Type.String({ description: 'result: a stored result in this chat ("res_…").' })),
          chart: Type.Optional(Type.String({ description: "chart: a chart spec (JSON), as in a ```chart block." })),
          link: Type.Optional(
            Type.Object({
              type: Type.String({ description: "chat | note | task | url | artifact" }),
              ref: Type.String(),
              label: Type.Optional(Type.String()),
            }),
          ),
          from: Type.Optional(Type.String()),
          to: Type.Optional(Type.String()),
        }),
        { description: "The operations, applied in order." },
      ),
    }),
  },
];
