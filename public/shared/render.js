// Shared card rendering used by all three surfaces (editor preview, reviewer
// preview, terminal). Keeping one renderer guarantees the same approved rich
// text appears identically everywhere.
import { sanitizeRichText } from './sanitize.js';

const STRIP_CONTROLS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

export function cleanTitle(value) {
  return String(value == null ? '' : value)
    .replace(STRIP_CONTROLS, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

export function renderRichText(container, bodyHtml) {
  container.replaceChildren(sanitizeRichText(bodyHtml));
  return container;
}

export function renderCard(card, { className = 'announcement-card' } = {}) {
  const article = document.createElement('article');
  article.className = className;
  if (card && card.id) article.dataset.cardId = String(card.id);

  const heading = document.createElement('h2');
  heading.className = 'card-title';
  heading.textContent = cleanTitle(card && card.title);

  const body = document.createElement('div');
  body.className = 'card-body rich-text';
  renderRichText(body, card && card.body);

  article.append(heading, body);
  return article;
}

export function renderCards(container, cards, options) {
  const fragment = document.createDocumentFragment();
  for (const card of cards || []) fragment.appendChild(renderCard(card, options));
  container.replaceChildren(fragment);
}
