/**
 * Read-aloud audio for completed turns: a `turn/end` listener that synthesizes
 * each turn's closing prose, plus a filesystem cache under the Harness home.
 *
 * Audio is regenerable presentation, never durable Session state — nothing here
 * appends to the Session log, and a cache miss is an ordinary outcome resolved
 * by synthesizing again.
 *
 * The browser reaches `audio()` through the plugin's own RPC channel rather
 * than a generated Remote, because an external plugin cannot contribute to the
 * Host's fixed Remote assembly.
 * @module @dsh-external/dsh-read-aloud/service
 */
import { Context, Service } from '@deepseek-ai/cordis';
import type { ReadAloudSourceResolver, SpeechAudioRequest, SpeechAudioResult, SpeechFileAudioRequest, SpeechFileAudioResult, SpeechSourceAudioRequest, SpeechSourceAudioResult, SpeechSourcePregenerateRequest, SpeechPlaybackFailureReport } from './cache-types.ts';
declare module '@deepseek-ai/cordis' {
    interface Context {
        readAloud: ReadAloudService;
    }
}
/** Required deployment policy for cached read-aloud audio. */
export interface Config {
    /** Days a synthesized artifact is served before it is swept. */
    readonly ttlDays: number;
    /**
     * Synthesize every completed turn as it ends. False leaves synthesis to the
     * first playback request, trading latency for spend on turns nobody plays.
     */
    readonly synthesizeOnTurnEnd: boolean;
    readonly fileMaxChars: number;
    readonly fileSegmentChars: number;
}
/**
 * Cached read-aloud audio for finalized assistant messages.
 *
 * The Host resolves spoken text from the Session log by `messageId`, so a
 * browser sends identity rather than prose and no conversation surface has to
 * carry the text.
 */
export declare class ReadAloudService extends Service {
    static inject: string[];
    private readonly store;
    private readonly synthesizeOnTurnEnd;
    private readonly fileMaxChars;
    private readonly fileSegmentChars;
    /** In-flight synthesis per cache key, so a turn-end job and a play request share one call. */
    private readonly inFlight;
    private readonly sources;
    /**
     * @param ctx - Host context carrying the Session store and the tts seam.
     * @param config - Required retention and trigger policy.
     */
    constructor(ctx: Context, config: Config);
    /** Sweep expired artifacts once at startup, then follow completed turns. */
    protected [Service.init](): void;
    /**
     * Consume a background promise nobody awaits, reporting a rejection as a
     * warning.
     *
     * Read-aloud audio is a regenerable cache, so a failed background job costs
     * one unplayable message: playback resynthesizes on demand and reports its
     * own failure through {@link ReadAloudService.audio}. An unhandled rejection
     * here would instead reach the Host's `unhandledRejection` fail-loud handler
     * and exit the process, so this boundary is what keeps a transient speech
     * route or filesystem failure from taking the server down with it.
     *
     * @param work - the promise to consume; its value is discarded.
     * @param description - what was being attempted, used in the warning.
     */
    private detach;
    /**
     * Read one message's audio, synthesizing it when the cache does not hold it.
     * @param request - the Session and message to read aloud.
     * @returns base64 audio, or an explicit failure.
     */
    audio(request: SpeechAudioRequest): Promise<SpeechAudioResult>;
    fileAudio(request: SpeechFileAudioRequest, signal: AbortSignal): Promise<SpeechFileAudioResult>;
    /**
     * Register a named Host-side reading source (for example, `'decisions'`).
     * @param name - non-empty source identifier without colons.
     * @param resolver - resolves one reading's text and format by identity.
     * @returns disposer that unregisters this source.
     */
    registerSource(name: string, resolver: ReadAloudSourceResolver): () => void;
    sourceAudio(request: SpeechSourceAudioRequest, signal: AbortSignal): Promise<SpeechSourceAudioResult>;
    /**
     * Synthesize every uncached segment of a registered source reading in the background.
     * Honors `synthesizeOnTurnEnd` so eager synthesis stays controlled by one policy switch.
     * @param request - owning session, source name, and item key to pre-generate.
     */
    pregenerateSource(request: SpeechSourcePregenerateRequest): void;
    private synthesizeSource;
    private resolveSourceSegments;
    private isNestedSession;
    private segmentedAudio;
    private deliverSegment;
    private readFileSource;
    private refuseFile;
    private refuseSource;
    /**
     * Log a refused audio request and return it unchanged.
     *
     * A refused request reaches the browser as a result code rather than a
     * thrown error, so nothing else records it: the reader sees one tooltip and
     * the Host keeps no trace. Logging here is what makes an on-demand failure
     * diagnosable afterwards, as the turn-end job already is.
     *
     * @param request - the addressed Session and message.
     * @param failure - the failure being returned to the caller.
     * @returns `failure`, unchanged.
     */
    private refuse;
    /**
     * Record a playback failure the browser half observed.
     *
     * Decoding and audio-element playback run after this process has already
     * answered, so their failures are invisible here and would otherwise leave
     * the reader's "could not play" tooltip as the only evidence.
     *
     * @param report - the addressed message, the stage that failed, and why.
     */
    reportPlaybackFailure(report: SpeechPlaybackFailureReport): void;
    private readSessionText;
    private synthesizeClosingMessage;
    /**
     * Synthesize and cache one reading's audio, joining any in-flight call for
     * the same key so a turn-end job and a playback request never bill twice.
     * @param messageId - the cache key: a message id, or a file part's content key.
     * @param text - the prose to speak.
     * @returns the synthesized audio bytes.
     */
    private ensureAudio;
    private synthesizeAndStore;
}
