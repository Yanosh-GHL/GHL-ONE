"use client";

import * as React from "react";
import { RoomEvent, type Room } from "livekit-client";
import { patchActiveRoom } from "./liveStore";
import { clearLiveSession, type LiveSession } from "./liveSession";
import { viewOf, type PeerView } from "./useLiveKit";
import { AudioSink } from "./VideoTile";

/* ------------------------------------------------------------- persisted call */
/**
 * The persisted call's home in the React tree: the single remote-audio sink (so voices keep
 * playing while the user works elsewhere) plus the mic / camera / share / participant / quality
 * truth behind the mini bar. Mounted for as long as the session exists, on every page of the shell.
 */
export function SessionBridge({ session }: { session: LiveSession }) {
  const room: Room = session.room;
  const [tick, setTick] = React.useState(0);

  React.useEffect(() => {
    const bump = () => setTick((t) => t + 1);
    const onGone = () => clearLiveSession();
    room
      .on(RoomEvent.ParticipantConnected, bump)
      .on(RoomEvent.ParticipantDisconnected, bump)
      .on(RoomEvent.TrackSubscribed, bump)
      .on(RoomEvent.TrackUnsubscribed, bump)
      .on(RoomEvent.TrackPublished, bump)
      .on(RoomEvent.TrackUnpublished, bump)
      .on(RoomEvent.LocalTrackPublished, bump)
      .on(RoomEvent.LocalTrackUnpublished, bump)
      .on(RoomEvent.TrackMuted, bump)
      .on(RoomEvent.TrackUnmuted, bump)
      .on(RoomEvent.ParticipantMetadataChanged, bump)
      .on(RoomEvent.ConnectionQualityChanged, bump)
      .on(RoomEvent.ActiveSpeakersChanged, bump)
      .on(RoomEvent.Disconnected, onGone);
    return () => {
      room
        .off(RoomEvent.ParticipantConnected, bump)
        .off(RoomEvent.ParticipantDisconnected, bump)
        .off(RoomEvent.TrackSubscribed, bump)
        .off(RoomEvent.TrackUnsubscribed, bump)
        .off(RoomEvent.TrackPublished, bump)
        .off(RoomEvent.TrackUnpublished, bump)
        .off(RoomEvent.LocalTrackPublished, bump)
        .off(RoomEvent.LocalTrackUnpublished, bump)
        .off(RoomEvent.TrackMuted, bump)
        .off(RoomEvent.TrackUnmuted, bump)
        .off(RoomEvent.ParticipantMetadataChanged, bump)
        .off(RoomEvent.ConnectionQualityChanged, bump)
        .off(RoomEvent.ActiveSpeakersChanged, bump)
        .off(RoomEvent.Disconnected, onGone);
    };
  }, [room]);

  const peers = React.useMemo<PeerView[]>(() => {
    const list = [viewOf(room.localParticipant, true)];
    for (const p of room.remoteParticipants.values()) list.push(viewOf(p, false));
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room, tick]);

  const me = peers[0];
  React.useEffect(() => {
    if (!me) return;
    patchActiveRoom({ micOn: me.micOn, camOn: me.camOn, sharing: me.sharing, participants: peers.length, quality: me.quality });
  }, [me, peers.length]);

  return <AudioSink peers={peers} />;
}

