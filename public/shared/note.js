// Shared note-page renderer. Notes are same-site supplemental pages reached
// through the only legal outbound links allowed in announcement bodies.
import { sanitizeRichText } from './sanitize.js';

async function load() {
  const host = document.getElementById('note-body');
  if (!host) return;
  const slug = host.dataset.noteSlug;
  try {
    const res = await fetch(`/api/note/${encodeURIComponent(slug)}`, { cache: 'no-store' });
    if (!res.ok) throw new Error('note not found');
    const note = await res.json();
    const title = document.getElementById('note-title');
    if (title) title.textContent = note.title;
    host.replaceChildren(sanitizeRichText(note.body));
    document.title = note.title;
  } catch {
    host.textContent = '该说明暂时无法加载。';
  }
}

load();
