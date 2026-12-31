import { defineDoc } from "@earendil-works/pi-durable";

export type MeetingStatus =
  | "ingested"
  | "preparing"
  | "transcribing"
  | "aligning"
  | "linking"
  | "merging"
  | "identifying"
  | "replacing"
  | "done"
  | "failed"
  | "needs_review";

export type MeetingDoc = {
  meetingId: string;
  folder: string;
  date: string;
  createdAt: string;
  audio: {
    path: string;
    sha256: string;
    format: string;
    durationS: number;
    sizeBytes: number;
    channels?: number;
    sampleRate?: number;
  };
  status: MeetingStatus;
  preparedAt?: string;
  warnings?: string[];
  error?: { phase: string; message: string; at: string };
  chunkPlan: {
    overlapS: number;
    chunks: { index: number; startS: number; endS: number; path: string; sha256: string }[];
  };
  models: Record<
    string,
    {
      modelId: string;
      status: "pending" | "running" | "done" | "failed";
      artifact?: string;
      provider?: string;
      attempts: number;
      usage?: { seconds: number; costUsd: number };
      error?: string;
    }
  >;
  alignment?: {
    artifact: string;
    speakerCount: number;
    confidence: "high" | "medium" | "low";
    warnings: string[];
  };
  link?: {
    embeddingModel: string;
    embeddingDim: number;
    embeddingsPath: string;
    clustersPath: string;
    galleryMatchPath: string;
    clusters: {
      clusterId: string;
      label: string;
      durationS: number;
      turnCount: number;
      match?: {
        personFolder: string | null;
        score: number;
        margin: number;
        decision: "auto" | "gray" | "none";
      };
    }[];
    warnings: string[];
  };
  merge?: {
    reportPath: string;
    turns: number;
    consensusTurns: number;
    notUnderstoodTurns: number;
    agentConversationId?: number;
  };
  speakerMap?: {
    path: string;
    agentConversationId?: number;
    identified: number;
    unmatchedNames: string[];
    enrolled: { personFolder: string; clusterId: string; samplesAdded: number }[];
    createdPersons: string[];
    unidentified: number;
  };
  final: {
    mergedPath?: string;
    finalPath?: string;
  };
  costUsd: number;
  pipelineTaskId?: number;
};

export const MeetingDocToken = defineDoc<MeetingDoc>({
  kind: "minutes.meeting",
  version: 1,
  scope: "conversation",
  history: "rewindable",
  fork: "initial",
  initial: () => ({
    meetingId: "",
    folder: "",
    date: "",
    createdAt: "",
    audio: {
      path: "",
      sha256: "",
      format: "",
      durationS: 0,
      sizeBytes: 0,
    },
    status: "ingested",
    chunkPlan: { overlapS: 6, chunks: [] },
    models: {},
    final: {},
    costUsd: 0,
  }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 16,
});
