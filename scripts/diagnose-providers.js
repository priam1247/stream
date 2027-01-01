#!/usr/bin/env node
/**
 * Diagnostic script to show which providers are being searched and what they return.
 * Run: node scripts/diagnose-providers.js "game of thrones" --type series --season 1 --episode 1
 */

const path = require('path');
const adapter = require('../lib/movies/adapter.js');

async function main() {
  const args = process.argv.slice(2);
  const title = args.filter(a => !a.startsWith('--')).join(' ') || 'game of thrones';
  const type = args.includes('--movie') ? 'movie' : args.includes('--series') ? 'series' : 'series';
  const season = parseInt(args.find(a => a.startsWith('--season='))?.split('=')[1] || '1');
  const episode = parseInt(args.find(a => a.startsWith('--episode='))?.split('=')[1] || '1');

  console.log(`\n🔍 Diagnosing: "${title}" (${type}${type === 'series' ? ` S${String(season).padStart(2,'0')}E${String(episode).padStart(2,'0')}` : ''})\n`);

  // 1. Search metadata
  console.log('📋 Step 1: Metadata Search');
  console.log('─'.repeat(60));
  const items = await adapter.search(title, { type });
  if (!items.length) {
    console.log('❌ No metadata found!');
    console.log('   This means Cinemeta/IMDb/TVMaze all failed to find this title.');
    console.log('   Without IMDb/TMDB IDs, vidsrc and vaplayer cannot search.\n');
    process.exit(1);
  }

  const item = items[0];
  console.log(`✅ Found: ${item.title} (${item.year})`);
  console.log(`   Source: ${item.source || 'unknown'}`);
  console.log(`   IMDb ID: ${item.imdbId || '❌ MISSING'}`);
  console.log(`   TMDB ID: ${item.tmdbId || '❌ MISSING'}`);
  console.log(`   TV Maze ID: ${item.tvmazeId || 'not set'}`);
  console.log(`   MAL ID: ${item.malId || 'not set'}`);
  console.log();

  // 2. Show provider status
  console.log('🔌 Step 2: Provider Status');
  console.log('─'.repeat(60));
  const providers = await adapter.providers();
  for (const p of providers) {
    const emoji = p.state === 'live' ? '✅' : p.state === 'open' ? '⚠️' : '❌';
    console.log(`${emoji} ${p.id.padEnd(15)} tier ${p.tier}  wins: ${String(p.wins).padStart(3)}  fails: ${String(p.fails).padStart(3)}  trust: ${p.trust}  state: ${p.state}`);
  }
  console.log();

  // 3. Check which providers will actually run
  console.log('🎯 Step 3: Provider Eligibility');
  console.log('─'.repeat(60));

  const willRun = [];

  // MovieBox - always runs
  willRun.push('moviebox (uses its own catalog search)');

  // vidsrc - needs tmdbId
  if (item.tmdbId) {
    willRun.push(`vidsrc (has tmdbId=${item.tmdbId})`);
  } else {
    console.log(`⚠️  vidsrc: SKIPPED - no tmdbId`);
  }

  // vaplayer - needs imdbId
  if (item.imdbId) {
    willRun.push(`vaplayer (has imdbId=${item.imdbId})`);
  } else {
    console.log(`⚠️  vaplayer: SKIPPED - no imdbId`);
  }

  // torrents - need imdbId or title
  if (item.imdbId || item.title) {
    willRun.push('yts, torrentio, eztv, nyaa, knaben, solidtorrents, torrentscsv, apibay');
  }

  console.log('\nProviders that will be searched:');
  for (const p of willRun) {
    console.log(`  ✅ ${p}`);
  }
  console.log();

  // 4. Test actual resolution
  console.log('🔬 Step 4: Resolution Test');
  console.log('─'.repeat(60));

  try {
    const opts = {
      title: item.title,
      year: item.year,
      type,
      imdbId: item.imdbId,
      tmdbId: item.tmdbId,
      tvmazeId: item.tvmazeId,
      malId: item.malId,
    };

    if (type === 'series') {
      opts.season = season;
      opts.episode = episode;
    }

    console.log(`Attempting to resolve...`);
    const result = await adapter.identify(opts);
    console.log(`✅ Resolution successful!`);
    console.log(`   Candidates found: ${result.candidates?.length || 0}`);
    if (result.candidates?.length > 0) {
      console.log(`   Top candidate: ${result.candidates[0].title}`);
      console.log(`   Provider: ${result.candidates[0].provider}`);
    }
  } catch (err) {
    console.log(`❌ Resolution failed: ${err.message}`);
    if (err.reasons) {
      console.log('\n   Reasons:');
      for (const reason of err.reasons.slice(0, 5)) {
        console.log(`     • ${reason}`);
      }
    }
  }

  console.log('\n' + '═'.repeat(60));
  console.log('💡 Key Insights:');
  console.log('─'.repeat(60));
  if (!item.imdbId && !item.tmdbId) {
    console.log('❌ CRITICAL: No IMDb or TMDB ID found!');
    console.log('   - vidsrc and vaplayer CANNOT search without these IDs');
    console.log('   - Only MovieBox and torrents (by title) will be searched');
    console.log('   - Solution: Get a TMDB API key or ensure Cinemeta/IMDb are working');
  } else if (!item.tmdbId) {
    console.log('⚠️  WARNING: No TMDB ID');
    console.log('   - vidsrc will be skipped');
    console.log('   - vaplayer and torrents will still work');
  } else if (!item.imdbId) {
    console.log('⚠️  WARNING: No IMDb ID');
    console.log('   - vaplayer will be skipped');
    console.log('   - vidsrc and torrents will still work');
  } else {
    console.log('✅ All IDs present - all providers can be searched');
  }

  if (!item.tmdbKey) {
    console.log('\n⚠️  TMDB_API_KEY not set in environment');
    console.log('   Get one free at: https://www.themoviedb.org/settings/api');
  }
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
