export type AlignmentConfidence = "high" | "medium" | "low";

export interface AlignmentCandidate {
  model: string;
  text: string;
  source: "words" | "segments";
  tokenCount: number;
  startS: number;
  endS: number;
}

export interface AlignmentTurn {
  turnId: string;
  startS: number;
  endS: number;
  localLabels: Record<string, string>;
  speakerAgreement: boolean;
  candidates: Record<string, AlignmentCandidate>;
  clusterId?: string;
  fallback?: boolean;
}

export interface AlignmentModelInfo {
  model: string;
  alias: string;
  hasDiarization: boolean;
  usedWords: boolean;
  role: "primary" | "secondary" | "text";
}

export interface AlignmentResult {
  version: 1;
  meetingId: string;
  audioSha256: string;
  durationS: number;
  inputHash: string;
  models: AlignmentModelInfo[];
  primaryDiarizer: string | null;
  secondaryDiarizer: string | null;
  fallback: boolean;
  turnCount: number;
  speakerCount: number;
  confidence: AlignmentConfidence;
  warnings: string[];
  turns: AlignmentTurn[];
}

export function alignmentModelAlias(modelId: string): string {
  if (modelId === "microsoft/mai-transcribe-2") return "mai";
  if (modelId === "elevenlabs/scribe-v2") return "scribe";
  if (modelId === "openai/whisper-large-v3-turbo") return "whisper";
  const slug = modelId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return slug || "model";
}
