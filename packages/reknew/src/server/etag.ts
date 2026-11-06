export function generateWeakEtag(_content: string): string {
  throw new Error('Not implemented');
}

export function parseIfNoneMatch(_header: string | null | undefined): string[] {
  throw new Error('Not implemented');
}

export function matchesIfNoneMatch(
  _ifNoneMatchHeader: string | null | undefined,
  _currentEtag: string,
): boolean {
  throw new Error('Not implemented');
}
