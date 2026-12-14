/** Automatic turn-history compaction when Xingchi hits its per-session turn limit. */
import { createHash } from 'node:crypto';
import type { GeminiBody } from './requestOptions';

type ContentItem = NonNullable<GeminiBody['contents']>[number];

interface CompactionCacheEntry {
  prefixCount: number;
  prefixHash: string;
  summary: string;
}

const MAX_CACHE_ENTRIES = 16;
const DEFAULT_KEEP_MODEL_TURNS = 35;
const MAX_TRANSCRIPT_CHARS = 48_000;
const MAX_FALLBACK_CHARS = 8_000;

const compactionCache: CompactionCacheEntry[] = [];

export function clearCompactionCache(): void {
  compactionCache.length = 0;
}

export function isSessionTurnLimitError(status: number, errorBody: string): boolean {
  if (status !== 400 || !errorBody) return false;
  return /session_turn_limit_exceeded|reached\s+\d+\s+model\s+turns/i.test(errorBody);
}

/** Group contents into whole turns without splitting a functionCall / functionResponse exchange. */
export function splitTurnGroups(contents: ContentItem[] = []): ContentItem[][] {
  const groups: ContentItem[][] = [];
  for (const content of contents) {
    const startsTurn = content.role !== 'model' && !content.parts?.some((part) => part.functionResponse);
    if (!groups.length || startsTurn) groups.push([]);
    groups[groups.length - 1].push(content);
  }
  return groups;
}

export function countModelTurns(contents: ContentItem[] = []): number {
  let turns = 0;
  for (const content of contents) {
    if (content.role === 'model') turns += 1;
  }
  return turns;
}

function hashGroups(groups: ContentItem[][]): string {
  return createHash('sha256').update(JSON.stringify(groups)).digest('hex');
}

function rememberCompaction(entry: CompactionCacheEntry): void {
  const existing = compactionCache.findIndex(
    (item) => item.prefixCount === entry.prefixCount && item.prefixHash === entry.prefixHash,
  );
  if (existing >= 0) compactionCache.splice(existing, 1);
  compactionCache.push(entry);
  while (compactionCache.length > MAX_CACHE_ENTRIES) compactionCache.shift();
}

function buildCompactedContents(summary: string, keptGroups: ContentItem[][]): ContentItem[] {
  return [
    {
      role: 'user',
      parts: [
        {
          text:
            '<CONTEXT_SUMMARY>\n' +
            'Earlier turns in this conversation were automatically compacted to stay within the upstream turn limit.\n\n' +
            summary.trim() +
            '\n</CONTEXT_SUMMARY>',
        },
      ],
    },
    {
      role: 'model',
      parts: [{ text: 'Understood. Continuing with the compacted conversation context.' }],
    },
    ...keptGroups.flat(),
  ];
}

/** Reuse a cached compaction prefix so turns 106+ do not hit HTTP 400 again. */
export function applyCachedCompaction(body: GeminiBody): GeminiBody {
  const contents = body.contents;
  if (!Array.isArray(contents) || contents.length < 4 || !compactionCache.length) return body;
  const groups = splitTurnGroups(contents);
  for (let i = compactionCache.length - 1; i >= 0; i--) {
    const entry = compactionCache[i];
    if (groups.length <= entry.prefixCount) continue;
    if (hashGroups(groups.slice(0, entry.prefixCount)) === entry.prefixHash) {
      return {
        ...body,
        contents: buildCompactedContents(entry.summary, groups.slice(entry.prefixCount)),
      };
    }
  }
  return body;
}

function formatPartSnippet(part: Record<string, unknown>, maxLen: number): string {
  if (part.thought === true) return '';
  if (typeof part.text === 'string' && part.text.trim()) {
    const clean = part.text.replace(/\s+/g, ' ').trim();
    return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean;
  }
  const fnCall = part.functionCall as { name?: unknown } | undefined;
  if (fnCall && typeof fnCall.name === 'string') return `[tool:${fnCall.name}]`;
  const fnResp = part.functionResponse as { name?: unknown } | undefined;
  if (fnResp && typeof fnResp.name === 'string') return `[tool_result:${fnResp.name}]`;
  return '';
}

export function buildTranscriptForSummary(groups: ContentItem[][], maxChars = MAX_TRANSCRIPT_CHARS): string {
  const lines: string[] = [];
  for (const group of groups) {
    for (const item of group) {
      const role = item.role === 'model' ? 'Assistant' : 'User';
      const snippets = (item.parts || [])
        .map((part) => formatPartSnippet(part as Record<string, unknown>, 600))
        .filter(Boolean);
      if (snippets.length) lines.push(`${role}: ${snippets.join(' ')}`);
    }
  }
  const full = lines.join('\n');
  if (full.length <= maxChars) return full;
  const headSize = Math.floor(maxChars * 0.35);
  const tailSize = maxChars - headSize - 64;
  return `${full.slice(0, headSize)}\n...[earlier turns omitted]...\n${full.slice(-tailSize)}`;
}

export function buildFallbackSummary(groups: ContentItem[][]): string {
  const userLines: string[] = [];
  const assistantLines: string[] = [];
  for (const group of groups) {
    for (const item of group) {
      const snippets = (item.parts || [])
        .map((part) => formatPartSnippet(part as Record<string, unknown>, 300))
        .filter(Boolean);
      if (!snippets.length) continue;
      const line = snippets.join(' ');
      if (item.role === 'model') assistantLines.push(`- ${line}`);
      else userLines.push(`- ${line}`);
    }
  }
  const recentUsers = userLines.slice(-12).join('\n');
  const recentAssistant = assistantLines.slice(-10).join('\n');
  const combined =
    `Compacted ${groups.length} earlier turn group(s).\n` +
    (recentUsers ? `\nRecent user requests:\n${recentUsers}\n` : '') +
    (recentAssistant ? `\nRecent assistant progress:\n${recentAssistant}` : '');
  return combined.slice(0, MAX_FALLBACK_CHARS).trim();
}

export async function compactTurnHistory(
  body: GeminiBody,
  summarize?: (transcript: string) => Promise<string | undefined>,
  keepModelTurns = DEFAULT_KEEP_MODEL_TURNS,
): Promise<GeminiBody> {
  const contents = body.contents;
  if (!Array.isArray(contents) || contents.length < 4) return body;
  const groups = splitTurnGroups(contents);
  if (groups.length <= 1) return body;

  // Keep the most recent whole turn groups whose model turns fit within keepModelTurns.
  let keptModelTurns = 0;
  let splitIndex = groups.length - 1;
  for (let i = groups.length - 1; i >= 1; i--) {
    const turns = countModelTurns(groups[i]);
    if (i < groups.length - 1 && keptModelTurns + turns > keepModelTurns) break;
    keptModelTurns += turns;
    splitIndex = i;
  }

  // Ensure we actually drop at least one group (or at least half when all turns sit in a huge tool loop).
  if (splitIndex <= 0) {
    splitIndex = Math.max(1, Math.floor(groups.length / 2));
  }

  const droppedGroups = groups.slice(0, splitIndex);
  const keptGroups = groups.slice(splitIndex);
  const prefixHash = hashGroups(droppedGroups);
  const cached = compactionCache.find((entry) => entry.prefixCount === splitIndex && entry.prefixHash === prefixHash);

  let summary = cached?.summary;
  if (!summary) {
    const transcript = buildTranscriptForSummary(droppedGroups);
    if (summarize && transcript) {
      try {
        const generated = (await summarize(transcript))?.trim();
        if (generated) summary = generated;
      } catch {
        // Fall back to deterministic structural summary below.
      }
    }
    if (!summary) summary = buildFallbackSummary(droppedGroups);
    rememberCompaction({ prefixCount: splitIndex, prefixHash, summary });
  }

  return {
    ...body,
    contents: buildCompactedContents(summary, keptGroups),
  };
}
