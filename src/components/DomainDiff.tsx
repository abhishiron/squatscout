/**
 * Renders a lookalike domain with the characters that differ from the real brand
 * highlighted, so "rnicrosoft.com" visibly shows its "rn".
 * Alignment is a character-level LCS between the two strings.
 */
function diffMask(candidate: string, brand: string): boolean[] {
  const a = candidate;
  const b = brand;
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const changed = new Array(a.length).fill(true);
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      changed[i] = false;
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
    else j++;
  }
  return changed;
}

export function DomainDiff({ domain, brand, className = "" }: { domain: string; brand?: string; className?: string }) {
  if (!brand || domain === brand) return <span className={`domain whitespace-nowrap ${className}`}>{domain}</span>;
  const mask = diffMask(domain, brand);
  const runs: Array<{ text: string; changed: boolean }> = [];
  for (let k = 0; k < domain.length; k++) {
    const last = runs.at(-1);
    if (last && last.changed === mask[k]) last.text += domain[k];
    else runs.push({ text: domain[k], changed: mask[k] });
  }
  return (
    <span className={`domain whitespace-nowrap ${className}`} aria-label={domain}>
      {runs.map((r, k) =>
        r.changed ? (
          <mark key={k} className="rounded-[3px] bg-signal-soft px-[1px] text-signal underline decoration-2 underline-offset-[3px]">
            {r.text}
          </mark>
        ) : (
          <span key={k}>{r.text}</span>
        ),
      )}
    </span>
  );
}
