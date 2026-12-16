import { z } from 'zod';

/**
 * FMDEV-1347: the scrub record fmweb-be writes on each stored version (fs.files metadata.scrub), saying whether
 * FortMesa changed the file at upload. Same rules as the gateway's scrubRecordSchema (fmmcp-gw
 * src/tools/output-schemas.ts), which serves the relayed methods: declared fields only; kinds and counts only, never
 * finding text (the record is read by models, and a crafted upload must not put words in an agent's context); a
 * kind outside CATEGORY/DETAIL becomes OTHER/OTHER; a record that cannot be read is dropped, so it reads as absent,
 * which means unknown.
 */
export const SCRUB_STATES = ['modified', 'unchanged', 'off'] as const;
type ScrubState = (typeof SCRUB_STATES)[number];

const SCRUB_KIND = /^[A-Z0-9_]+\/[A-Z0-9_]+$/;
const scrubRecordSchema = z.object({
  state: z.enum(SCRUB_STATES),
  engine: z.string().nullish(),
  removed: z
    .array(z.object({ kind: z.string().regex(SCRUB_KIND).catch('OTHER/OTHER'), count: z.number() }))
    .max(20)
    .nullish(),
  original: z.object({ sha256: z.string().nullish(), length: z.number().nullish() }).nullish(),
});
export type ScrubRecord = z.infer<typeof scrubRecordSchema>;

/** The declared fields of a scrub record, or undefined when there is none or it cannot be read. */
export function projectScrub(raw: unknown): ScrubRecord | undefined {
  if (raw === undefined || raw === null) return undefined;
  const parsed = scrubRecordSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

/** Read the backend's X-FortMesa-Scrub download header: one of the three states, or nothing. */
export function scrubStateFromHeader(value: string | null): { state: ScrubState } | undefined {
  const state = SCRUB_STATES.find((s) => s === value?.trim());
  return state === undefined ? undefined : { state };
}

/** The record on one version of a document detail: the requested version, or the newest (fileVersions[0]). */
export function scrubForVersion(details: Record<string, unknown> | null, versionId?: string): ScrubRecord | undefined {
  const versions = details?.fileVersions;
  if (!Array.isArray(versions)) return undefined;
  const rows = versions.filter((v): v is Record<string, unknown> => typeof v === 'object' && v !== null);
  const row = versionId === undefined ? rows[0] : rows.find((v) => v._id === versionId);
  const metadata = row?.metadata;
  if (typeof metadata !== 'object' || metadata === null) return undefined;
  return projectScrub((metadata as Record<string, unknown>).scrub);
}

/**
 * The sentence both document tools carry about the record. Word for word the gateway's SCRUB_PROSE (fmmcp-gw
 * src/tools/documents.ts), so an agent reads the same contract on either server.
 */
export const SCRUB_PROSE =
  'SCRUB RECORD: "scrub.state" says whether FortMesa changed the file at upload: "modified" (scripts or other ' +
  'active content were removed, so the stored bytes differ from what was sent; "original.sha256" and ' +
  '"original.length" describe the file as sent, and "removed" lists the kinds removed with counts), "unchanged" ' +
  '(stored exactly as sent), or "off" (stored without scrubbing because scrubbing was off for the scope; such a ' +
  'file may still carry active content). No "scrub" key means the version was uploaded before FortMesa recorded ' +
  'this: unknown, not unchanged. A "modified" file was changed by FortMesa, not by the person who uploaded it.';

/**
 * What a refused upload means, for the upload tool's description (FMDEV-1347 after-cut b). The error text itself
 * carries SCRUB_REFUSAL_HINT (src/shared/tool-helpers.ts).
 */
export const SCRUB_REFUSAL_PROSE =
  "REFUSED UPLOADS: when FortMesa's upload scrubber finds content it cannot make safe (for example an encrypted " +
  'file, or active content it could not remove), the upload fails with a message naming why and nothing is stored. ' +
  'Do not retry the same file unchanged; tell the user. Turning off "Scrub file uploads" in the scope\'s Documents ' +
  "settings is the user's decision, not an agent's.";
