'use strict';

const selections = require('../../lib/selections');

// XJX's .video command: yt-search's first result, then the EliteProTech video
// resolver (KnightBot followed by Keithsite) and direct Baileys URL delivery.
const config = require('../../config');
const media = require('../../lib/downloads/xjx');
const log = require('../../lib/logger')('video');

async function execute(sock, msg, args, extra) {
  const chatId = extra?.from || msg?.key?.remoteJid;
  const reply = (text) => sock.sendMessage(chatId, { text }, selections.quoteOpts(msg));
  
  // Parse quality from args (e.g., .video something 720p)
  let quality = 480; // default
  const filteredArgs = [];
  for (const a of args) {
    const q = String(a).match(/^(480|720|1080|2160)[pP]?$/);
    if (q) {
      quality = Number(q[1]);
    } else {
      filteredArgs.push(a);
    }
  }
  
  const input = filteredArgs.join(' ').trim();
  if (!input) return reply('🎬 Please provide a video name or YouTube URL.');

  try {
    return await media.downloadVideoCommand(sock, msg, extra, input, { quality });
  } catch (error) {
    log.warn(`request failed (${error?.code || 'FAILED'})`);
    if (error?.userMessage) return reply(`❌ ${error.userMessage}`);
    if (error?.code === 'NOT_FOUND') return reply('❌ No videos found for that search.');
    if (error?.code === 'NO_MEDIA') return reply('❌ Failed to fetch video. Please try again later.');
    return reply('❌ Download failed. Please try again later.');
  }
}

module.exports = {
  worker: true, // runs in a download worker process (lib/workers)
  name: 'video',
  aliases: ['ytmp4'],
  category: 'media',
  description: 'Download video from YouTube',
  usage: `${config.prefix || '.'}video <video name or URL> [480|720|1080|2160]`,
  execute,
};
