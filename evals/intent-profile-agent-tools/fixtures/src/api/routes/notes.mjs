const notes = [];

export function listNotes() {
  return { status: 200, body: notes.slice() };
}

export const routes = { "GET /notes": listNotes };
