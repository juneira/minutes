import { defineTask } from "@earendil-works/pi-durable";

export type PipelineTaskInput = {
  meetingId: string;
};

export type PipelineTaskState = {
  phase: "prepare";
};

export type PipelineTaskResult = {
  meetingId: string;
};

export const PipelineTask = defineTask<PipelineTaskInput, PipelineTaskState, PipelineTaskResult>({
  name: "minutes.pipeline",
  version: 1,
  initial: () => ({ phase: "prepare" }),
  phases: {
    prepare: async (_task, runtime, context) => {
      await runtime.commit(
        () => ({
          status: "terminal",
          outcome: {
            status: "failed",
            error: { message: "Fase prepare ainda não implementada (Fase 2)." },
          },
        }),
        context,
      );
    },
  },
  abort: async (_task, runtime, context) => {
    await runtime.commit(
      () => ({ status: "terminal", outcome: { status: "aborted" } }),
      context,
    );
  },
});
