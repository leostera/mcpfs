import type { RepoFileReadResponse } from "./api";

export interface SkillEditorBuffer {
  readonly saved: string;
  readonly draft: string;
  readonly sha256?: string;
}

export type SkillEditorBuffers = Readonly<Record<string, SkillEditorBuffer>>;

/** Revalidation never discards a local draft or advances its conflict-check baseline. */
export function receiveSkillHead(buffers: SkillEditorBuffers, file: RepoFileReadResponse): SkillEditorBuffers {
  const current = buffers[file.path];
  if (current && current.draft !== current.saved) return buffers;
  const content = file.content ?? "";
  return { ...buffers, [file.path]: { saved: content, draft: content, sha256: file.sha256 } };
}

/** A completed write updates the saved baseline, not edits typed while the write was pending. */
export function completeSkillWrite(
  buffers: SkillEditorBuffers,
  path: string,
  content: string,
  sha256?: string,
): SkillEditorBuffers {
  const current = buffers[path];
  const draft = current && current.draft !== current.saved ? current.draft : content;
  return { ...buffers, [path]: { saved: content, draft, sha256 } };
}
