/** Query values shared by the player, media playlists and storage readers. */
export type VideoRendition = "low" | "720p";

export function isVideoRendition(value: string | null): value is VideoRendition {
  return value === "low" || value === "720p";
}
