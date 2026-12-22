import { EventEmitter } from 'node:events';

/**
 * Reemplazo de `@livekit/rtc-node` para los tests unitarios (moduleNameMapper de Jest).
 *
 * El módulo real carga un addon nativo (FFI) que deja un handle abierto (`CustomGC`) que ni
 * `dispose()` libera: Jest no puede cerrar el worker y avisa "failed to exit gracefully". Los
 * tests no se conectan a LiveKit (usan rooms falsos), así que alcanza con los enums y clases
 * vacías. Lo que no está acá falla con un error claro si un test lo llega a usar.
 */

export enum RoomEvent {
  ParticipantConnected = 'participantConnected',
  ParticipantDisconnected = 'participantDisconnected',
  TrackPublished = 'trackPublished',
  TrackSubscribed = 'trackSubscribed',
  TrackUnsubscribed = 'trackUnsubscribed',
  DtmfReceived = 'dtmfReceived',
  Disconnected = 'disconnected',
  LocalTrackSubscribed = 'localTrackSubscribed',
}

export enum ParticipantKind {
  STANDARD = 0,
  INGRESS = 1,
  EGRESS = 2,
  SIP = 3,
  AGENT = 4,
}

export enum TrackKind {
  KIND_UNKNOWN = 0,
  KIND_AUDIO = 1,
  KIND_VIDEO = 2,
}

export enum TrackSource {
  SOURCE_UNKNOWN = 0,
  SOURCE_CAMERA = 1,
  SOURCE_MICROPHONE = 2,
}

const unavailable = (name: string) => () => {
  throw new Error(`${name} de @livekit/rtc-node no está disponible en los tests (ver src/testing/rtc-node.stub.ts)`);
};

export class Room extends EventEmitter {
  remoteParticipants = new Map();
  connect = unavailable('Room.connect');
}

export class AudioFrame {
  constructor(
    public data: Int16Array,
    public sampleRate: number,
    public channels: number,
    public samplesPerChannel: number,
  ) {}
}

export class AudioSource {
  constructor() {
    unavailable('AudioSource')();
  }
}

export class AudioStream {
  constructor() {
    unavailable('AudioStream')();
  }
}

export class TrackPublishOptions {
  constructor(public init?: unknown) {}
}

export const LocalAudioTrack = { createAudioTrack: unavailable('LocalAudioTrack.createAudioTrack') };

export class RemoteParticipant {}
export class RemoteTrack {}
export class RemoteTrackPublication {}

export const dispose = async (): Promise<void> => undefined;
