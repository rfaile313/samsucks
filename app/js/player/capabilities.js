// Samsung's 2019 media table and the existing newer-TV direct-play profile.
// Chromium version is a model-year proxy for AV1 only. AVPlay is the final
// capability check, since TV variants differ even within a model year.
const CONTAINERS = ['mp4', 'm4v', 'mov', 'mkv', 'webm', 'ts', 'mpegts', 'avi'];
const VIDEO = ['h264', 'hevc', 'vp9', 'mpeg4', 'mpeg2video', 'vc1'];
const AUDIO = ['aac', 'ac3', 'eac3', 'mp3', 'mp2', 'flac', 'opus', 'vorbis', 'pcm'];

export function playbackMode(media, audio, subtitlesSupported, { userAgent, isTV, uhd }) {
  const chrome = (userAgent.match(/(?:Chrome|Chromium)\/(\d+)/) || [])[1];
  const video = media.videoCodec;
  const format = String(media.videoResolution || '').toLowerCase();
  const tooLarge = isTV && !uhd && (Number(media.height) > 1080 ||
    Number(media.width) > 1920 || format === '4k' || format === '2160');
  const videoSupported = !tooLarge && (VIDEO.indexOf(video) !== -1 ||
    (video === 'av1' && Number(chrome) >= 85));
  if (!videoSupported || !subtitlesSupported) return 'transcode';
  const audioCodec = audio ? audio.codec : media.audioCodec;
  if (CONTAINERS.indexOf(media.container) !== -1 && (!audioCodec || AUDIO.indexOf(audioCodec) !== -1)) {
    return 'direct';
  }
  // Plex can remux H.264/HEVC to the AVPlay HLS profile and convert DTS audio.
  return video === 'h264' || video === 'hevc' ? 'stream' : 'transcode';
}
