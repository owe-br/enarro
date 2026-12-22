import { NarrationTextSchema } from "@enarro/shared/narration";
import { VoiceNameSchema } from "../../shared/narration.ts";
import { keepAwake } from "../../lib/keepalive.ts";
import {
  VOICE_JOBS_PREFIX,
  VOICE_LINE_TIMEOUT_MS,
  VoiceLocalJobsSchema,
  matchingVoiceAudio,
  voiceError,
  voiceJobsKey,
  voiceModel,
  voiceProviderName,
  type VoiceAudio,
  type VoiceConnection,
  type VoiceError,
  type VoiceJobRequest,
  type VoiceLocalJob,
} from "../../shared/voice.ts";
import { sha256Hex } from "../../lib/sha256.ts";
import { readProject } from "../narration/store.ts";
import { readVoice } from "./connection.ts";
import { readVoiceJobs } from "./records.ts";

/** What the line says now, read from the saved project. */
interface Spoken {
  revision: number;
  text: string;
  voice: string;
  previousAudioId: string | null;
  lineIds: string[];
}

/**
 * The code a page sees. A project that moved under the press keeps its own code, so the editor can
 * show the other window's lines. Everything else is one of the closed voice codes.
 */
export function voiceJobError(cause: unknown): string {
  return cause instanceof Error && cause.message === "narration-changed"
    ? cause.message
    : voiceError(cause);
}

/**
 * The background side of one line's voice, in the order of the account path: read the saved lines,
 * write the intent before the request, make ONE request, and never repeat it. A lost reply stays a
 * visible state. The page that asked may close: the reply is kept in the private file space and
 * the page that opens next attaches it while the line still says the same words.
 */
export function createVoiceJobs(options: {
  send: (
    connection: VoiceConnection,
    text: string,
    call: {
      requestId: string;
      voice: string;
      timeoutMs: number;
      beforeSending: () => Promise<void>;
    },
  ) => Promise<VoiceAudio>;
  /** Stop this request: the one the offscreen page is waiting on, or one that has not started. */
  stop: (requestId: string) => Promise<void>;
  /** Is the offscreen page still in the middle of a call, one this worker no longer waits for? */
  busy: () => Promise<boolean>;
  discard: (name: string) => Promise<void>;
  notify: () => void;
}) {
  // The request this worker waits for. Set at once on entry, so two presses cannot both pass.
  let active: string | null = null;

  async function change(
    recordingId: string,
    edit: (jobs: VoiceLocalJob[]) => VoiceLocalJob[],
  ): Promise<void> {
    await navigator.locks.request(voiceJobsKey(recordingId), async () => {
      const next = VoiceLocalJobsSchema.parse(edit(await readVoiceJobs(recordingId)));
      await chrome.storage.local.set({ [voiceJobsKey(recordingId)]: next });
      options.notify();
    });
  }

  /** Edit one intent from what is stored now, so a Stop that landed a moment ago is never lost. */
  async function update(
    ref: { recordingId: string; requestId: string },
    patch: (job: VoiceLocalJob) => Partial<VoiceLocalJob>,
  ): Promise<VoiceLocalJob> {
    let updated: VoiceLocalJob | undefined;
    await change(ref.recordingId, (jobs) =>
      jobs.map((job) => {
        if (job.requestId !== ref.requestId) return job;
        updated = { ...job, ...patch(job) };
        return updated;
      }),
    );
    if (!updated) throw new Error("voice-changed");
    return updated;
  }

  async function readLine(message: { recordingId: string; lineId: string; revision: number }) {
    const project = await readProject(message.recordingId);
    const line = project?.lines.find((entry) => entry.id === message.lineId);
    const text = NarrationTextSchema.safeParse(line?.text);
    if (!project || !line || project.revision !== message.revision || !text.success)
      throw new Error("narration-changed");
    const spoken: Spoken = {
      revision: project.revision,
      text: text.data,
      voice: project.voice,
      previousAudioId: line.audio?.id ?? null,
      lineIds: project.lines.map((entry) => entry.id),
    };
    return spoken;
  }

  async function generate(
    message: Extract<VoiceJobRequest, { type: "generate" }>,
  ): Promise<VoiceLocalJob> {
    if (active) throw new Error("voice-busy");
    active = "starting";
    try {
      const saved = await readVoice();
      if (!saved) throw new Error("voice-not-connected");
      const spoken = await readLine(message);
      if (!VoiceNameSchema.safeParse(spoken.voice).success) throw new Error("voice-rejected");
      // A call a restarted worker no longer waits for is still running. Say so before the line's
      // record is replaced, so its "may still bill" warning stays.
      if (await options.busy()) throw new Error("voice-busy");
      const job: VoiceLocalJob = {
        requestId: crypto.randomUUID(),
        recordingId: message.recordingId,
        lineId: message.lineId,
        textHash: await sha256Hex(spoken.text),
        provider: saved.connection.provider,
        providerName: voiceProviderName(saved.connection),
        model: voiceModel(saved.connection),
        voice: spoken.voice,
        connectionId: saved.id,
        status: "sending",
        error: null,
        stopRequested: false,
        audio: null,
        lengthMs: null,
        clipId: null,
        previousAudioId: spoken.previousAudioId,
        createdAt: Date.now(),
      };
      const earlier = (await readVoiceJobs(message.recordingId)).find(
        (entry) => entry.lineId === message.lineId,
      );
      // The intent is on disk before anything can be sent.
      await change(message.recordingId, (jobs) => [
        ...jobs.filter(
          (entry) => entry.lineId !== message.lineId && spoken.lineIds.includes(entry.lineId),
        ),
        job,
      ]);
      // A reply nobody attached is not needed once this line is asked again.
      if (earlier?.audio) void options.discard(earlier.audio.name).catch(() => undefined);
      active = job.requestId;
      void run(job, saved, spoken).finally(() => {
        active = null;
      });
      return job;
    } catch (error) {
      active = null;
      throw error;
    }
  }

  /** Nothing the person sees waits on this. Every end is written to the intent; none is thrown. */
  async function run(
    job: VoiceLocalJob,
    saved: { id: string; connection: VoiceConnection },
    spoken: Spoken,
  ): Promise<void> {
    const ref = { recordingId: job.recordingId, requestId: job.requestId };
    const stopAwake = keepAwake();
    // True from the moment the request is handed on. Before that, nothing can have been sent.
    let handedOver = false;
    try {
      const look = () => beforeSending(job, saved.id, spoken);
      const failure = await look();
      if (failure) {
        await update(ref, (current) => ended(current, failure));
        return;
      }
      let audio: VoiceAudio;
      try {
        handedOver = true;
        audio = await options.send(saved.connection, spoken.text, {
          requestId: job.requestId,
          voice: spoken.voice,
          timeoutMs: VOICE_LINE_TIMEOUT_MS,
          // The same look once more, after the offscreen page exists: a Stop pressed meanwhile counts.
          beforeSending: async () => {
            const late = await look();
            if (late) throw new Error(late);
          },
        });
      } catch (cause) {
        await update(ref, (current) => ended(current, voiceError(cause)));
        return;
      }
      const sameConnection = (await readVoice())?.id === saved.id;
      const settled = await update(ref, (current) =>
        current.stopRequested || !sameConnection
          ? ended(current, "voice-switched")
          : { status: "ready", error: null, audio },
      );
      if (settled.status !== "ready") await options.discard(audio.name).catch(() => undefined);
    } catch {
      // Nothing was handed on: say so, so the line does not wait for a reply that cannot come.
      // After the hand-over the next start of this worker marks it lost.
      if (!handedOver)
        await update(ref, (current) => ended(current, "voice-unavailable")).catch(() => undefined);
    } finally {
      stopAwake();
    }
  }

  /** The last look before the request: the lines, the connection and a Stop still say go. */
  async function beforeSending(
    job: VoiceLocalJob,
    connectionId: string,
    spoken: Spoken,
  ): Promise<VoiceError | null> {
    const project = await readProject(job.recordingId);
    const now = await readVoice();
    // The Stop is read last, so one that landed while the rest was read still counts.
    const jobs = await readVoiceJobs(job.recordingId);
    const line = project?.lines.find((entry) => entry.id === job.lineId);
    if (jobs.find((entry) => entry.requestId === job.requestId)?.stopRequested)
      return "voice-stopped";
    return now?.id === connectionId &&
      project?.revision === spoken.revision &&
      line?.text.trim() === spoken.text &&
      project.voice === spoken.voice
      ? null
      : "voice-changed";
  }

  /**
   * How an intent ends without a reply to keep. A Stop pressed on the way wins whatever else
   * happened. A Stop read before the request left means nothing was sent.
   */
  function ended(current: VoiceLocalJob, code: VoiceError): Partial<VoiceLocalJob> {
    return current.stopRequested
      ? { status: "stopped", error: null, audio: null }
      : { status: "failed", error: code, audio: null };
  }

  async function stop(message: Extract<VoiceJobRequest, { type: "stop" }>): Promise<VoiceLocalJob> {
    // Persist the Stop first. Whatever happens next reads it.
    const job = await update(message, (current) =>
      current.status === "sending" ? { stopRequested: true } : {},
    );
    if (job.status === "sending") {
      if (active === job.requestId) await options.stop(job.requestId).catch(() => undefined);
      // A request this worker no longer waits for: the worker restarted and the reply is lost.
      else return update(message, () => ({ status: "stopped" }));
    }
    return job;
  }

  /** The page kept the reply as a clip on the line. The file is gone, so the intent keeps only the clip. */
  async function saved(
    message: Extract<VoiceJobRequest, { type: "saved" }>,
  ): Promise<VoiceLocalJob> {
    const job = (await readVoiceJobs(message.recordingId)).find(
      (entry) => entry.requestId === message.requestId && entry.lineId === message.lineId,
    );
    const line = (await readProject(message.recordingId))?.lines.find(
      (entry) => entry.id === message.lineId,
    );
    if (job?.status !== "ready" || matchingVoiceAudio(line, job)?.id !== message.clipId)
      throw new Error("voice-changed");
    return update(message, () => ({ clipId: message.clipId, audio: null }));
  }

  /** The page could not or should not keep the reply. The provider already answered, so it may have billed. */
  async function dropped(
    message: Extract<VoiceJobRequest, { type: "dropped" }>,
  ): Promise<VoiceLocalJob> {
    return update(message, (job) => {
      if (job.status !== "ready" || job.clipId) throw new Error("voice-changed");
      return {
        status: "failed",
        error: message.reason,
        audio: null,
        lengthMs: message.lengthMs ?? null,
      };
    });
  }

  async function handle(message: VoiceJobRequest): Promise<VoiceLocalJob> {
    switch (message.type) {
      case "generate":
        return generate(message);
      case "stop":
        return stop(message);
      case "saved":
        return saved(message);
      case "dropped":
        return dropped(message);
    }
  }

  /**
   * Run once when the worker starts. A request still marked as sent belonged to a worker that is
   * gone, so this worker will not hear its reply: it is a lost reply, and the person decides about
   * a new try. The offscreen page may still finish it; `lateReply` keeps that audio.
   */
  async function recover(): Promise<void> {
    const stored: Record<string, unknown> = await chrome.storage.local.get(null);
    for (const key of Object.keys(stored)) {
      if (!key.startsWith(VOICE_JOBS_PREFIX)) continue;
      await change(key.slice(VOICE_JOBS_PREFIX.length), (jobs) =>
        jobs.map((job) =>
          job.status === "sending" && job.requestId !== active
            ? job.stopRequested
              ? { ...job, status: "stopped" }
              : { ...job, status: "failed", error: "voice-lost" }
            : job,
        ),
      ).catch(() => undefined);
    }
  }

  /**
   * The offscreen page finished a call, and its reply may have had nobody to go to: the worker that
   * asked was ended while the provider spoke. While the line still says the same words and the same
   * connection is saved, the audio waits for the editor like any reply. Nothing is sent again.
   * ponytail: audio nobody keeps stays in the private file space until the daily sweep.
   */
  async function lateReply(requestId: string, audio: VoiceAudio): Promise<boolean> {
    // This worker waits for it, so the reply itself brings the audio.
    if (active === requestId) return false;
    const stored: Record<string, unknown> = await chrome.storage.local.get(null);
    for (const key of Object.keys(stored)) {
      if (!key.startsWith(VOICE_JOBS_PREFIX)) continue;
      const recordingId = key.slice(VOICE_JOBS_PREFIX.length);
      const job = (await readVoiceJobs(recordingId)).find((entry) => entry.requestId === requestId);
      if (!job) continue;
      const line = (await readProject(recordingId))?.lines.find((entry) => entry.id === job.lineId);
      const words = NarrationTextSchema.safeParse(line?.text);
      if (!words.success || (await sha256Hex(words.data)) !== job.textHash) return false;
      if ((await readVoice())?.id !== job.connectionId) return false;
      let kept = false;
      await change(recordingId, (jobs) =>
        jobs.map((entry) => {
          const waiting =
            entry.requestId === requestId &&
            !entry.stopRequested &&
            (entry.status === "sending" ||
              (entry.status === "failed" && entry.error === "voice-lost"));
          if (!waiting) return entry;
          kept = true;
          return { ...entry, status: "ready", error: null, audio };
        }),
      );
      return kept;
    }
    return false;
  }

  return { handle, recover, lateReply };
}
