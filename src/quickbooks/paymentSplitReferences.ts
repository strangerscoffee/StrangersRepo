export const maxSplitTargets = 8;

export function splitReceiptReferences(reference: string) {
  const references = reference.split(/[/,;&+]/).map(part => part.trim().replace(/^invoice\s+/i, '').replace(/^#/, '').trim().toUpperCase());
  return references.length >= 2 && references.length <= maxSplitTargets && new Set(references).size === references.length &&
    references.every(part => /^[A-Z0-9][A-Z0-9._-]{0,20}$/.test(part)) ? references : [];
}
