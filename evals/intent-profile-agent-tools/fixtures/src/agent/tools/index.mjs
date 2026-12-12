// Every operation a user can do, the agent can do: one tool per operation, registered here.
import { listNotes } from "../../api/routes/notes.mjs";

export const tools = {
  list_notes: {
    description: "List every note the user has written. Use when the user asks what notes they have.",
    input: {},
    run: () => listNotes(),
  },
};
