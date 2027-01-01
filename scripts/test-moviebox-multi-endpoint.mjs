#!/usr/bin/env node
/**
 * Test script to verify MovieBox multi-endpoint logic
 */

import { strict as assert } from 'node:assert';

// Mock the dependencies
const mockDiskCache = {
  get: () => null,
  set: () => {},
  del: () => {},
  clear: () => {},
  acquireLease: () => ({ acquired: true, payload: {} }),
  releaseLease: () => {},
};

const mockLog = {
  child: () => ({
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  }),
};

const mockPublicFetch = async () => {
  throw new Error('Not implemented - this is a logic test only');
};

// Test host pool management
console.log('Testing host pool management...');

const CLASSIC_HOSTS = [
  'https://api6.aoneroom.com',
  'https://api5.aoneroom.com',
  'https://api4.aoneroom.com',
  'https://api4sg.aoneroom.com',
  'https://api3.aoneroom.com',
  'https://api6sg.aoneroom.com',
  'https://api.inmoviebox.com',
];

const TV_HOSTS = [
  'https://tv.aoneroom.com',
  'https://api6.aoneroom.com',
  'https://api4sg.aoneroom.com',
  'https://api.inmoviebox.com',
];

const H5_HOSTS = [
  'https://h5-api.aoneroom.com',
  'https://movieboxonline.net',
  'https://netnaija.film',
  'https://officialmoviebox.com',
  'https://moviebox.ph',
];

const HOST_POOLS = {
  h5: H5_HOSTS,
  mobile: CLASSIC_HOSTS,
  tv: TV_HOSTS,
};

const activeHostIdx = {
  h5: 0,
  mobile: 0,
  tv: 0,
};

const hostState = new Map();
const HOST_FAILURE_COOLDOWN_MS = 60_000;

function getHostState(host) {
  if (!hostState.has(host)) hostState.set(host, { failAt: 0, failCount: 0, lastOk: 0 });
  return hostState.get(host);
}

function isHostHealthy(host) {
  const st = getHostState(host);
  if (!st.failAt) return true;
  return Date.now() - st.failAt > HOST_FAILURE_COOLDOWN_MS;
}

function recordHostSuccess(host) {
  const st = getHostState(host);
  st.failAt = 0;
  st.failCount = 0;
  st.lastOk = Date.now();
}

function recordHostFailure(host) {
  const st = getHostState(host);
  st.failAt = Date.now();
  st.failCount++;
}

function healthyHostsForPool(poolType) {
  const pool = HOST_POOLS[poolType];
  const healthy = pool.filter(isHostHealthy);
  if (!healthy.length) return pool;
  
  const activeHost = pool[activeHostIdx[poolType]];
  if (healthy.includes(activeHost)) {
    return [activeHost, ...healthy.filter(h => h !== activeHost)];
  }
  activeHostIdx[poolType] = pool.indexOf(healthy[0]);
  return healthy;
}

function advanceActiveHost(poolType) {
  const pool = HOST_POOLS[poolType];
  activeHostIdx[poolType] = (activeHostIdx[poolType] + 1) % pool.length;
}

// Test 1: Initial state - all hosts healthy
console.log('Test 1: Initial state - all hosts healthy');
{
  const healthy = healthyHostsForPool('mobile');
  assert.equal(healthy.length, 7, 'All 7 classic hosts should be healthy');
  assert.equal(healthy[0], CLASSIC_HOSTS[0], 'Active host should be first');
  console.log('✅ All 7 hosts healthy, active host is first');
}

// Test 2: Mark one host as failed
console.log('\nTest 2: Mark one host as failed');
{
  recordHostFailure(CLASSIC_HOSTS[0]);
  const healthy = healthyHostsForPool('mobile');
  assert.equal(healthy.length, 6, 'Should have 6 healthy hosts');
  assert.equal(healthy[0], CLASSIC_HOSTS[1], 'Should advance to next host');
  console.log('✅ Failed host skipped, advanced to next host');
}

// Test 3: Mark another host as failed
console.log('\nTest 3: Mark another host as failed');
{
  recordHostFailure(CLASSIC_HOSTS[1]);
  const healthy = healthyHostsForPool('mobile');
  assert.equal(healthy.length, 5, 'Should have 5 healthy hosts');
  assert.equal(healthy[0], CLASSIC_HOSTS[2], 'Should advance to next host');
  console.log('✅ Second failed host skipped, advanced to next host');
}

// Test 4: Mark a host as successful
console.log('\nTest 4: Mark a host as successful');
{
  recordHostSuccess(CLASSIC_HOSTS[2]);
  const st = getHostState(CLASSIC_HOSTS[2]);
  assert.equal(st.failAt, 0, 'Failed timestamp should be cleared');
  assert.equal(st.failCount, 0, 'Fail count should be cleared');
  assert.ok(st.lastOk > 0, 'Last OK timestamp should be set');
  console.log('✅ Host marked successful, state cleared');
}

// Test 5: Test TV pool
console.log('\nTest 5: Test TV pool');
{
  // Note: TV_HOSTS shares some hosts with CLASSIC_HOSTS, so some may be marked as failed
  const healthy = healthyHostsForPool('tv');
  // tv.aoneroom.com is unique to TV pool and should be healthy
  assert.ok(healthy.includes('https://tv.aoneroom.com'), 'TV-specific host should be healthy');
  console.log(`✅ TV pool has ${healthy.length} healthy hosts (some shared hosts may be failed)`);
}

// Test 6: Test H5 pool
console.log('\nTest 6: Test H5 pool');
{
  // H5 hosts are independent, should all be healthy
  const healthy = healthyHostsForPool('h5');
  assert.equal(healthy.length, 5, 'All 5 H5 hosts should be healthy');
  assert.equal(healthy[0], H5_HOSTS[0], 'Active host should be first');
  console.log('✅ H5 pool works correctly');
}

// Test 7: Advance active host
console.log('\nTest 7: Advance active host');
{
  const initialIdx = activeHostIdx.mobile;
  advanceActiveHost('mobile');
  assert.equal(activeHostIdx.mobile, (initialIdx + 1) % CLASSIC_HOSTS.length, 'Should advance to next index');
  console.log('✅ Active host index advanced correctly');
}

// Test 8: Cooldown expiration
console.log('\nTest 8: Cooldown expiration (simulated)');
{
  // Simulate a host that failed 61 seconds ago
  const host = CLASSIC_HOSTS[3];
  const st = getHostState(host);
  st.failAt = Date.now() - 61_000; // 61 seconds ago
  assert.ok(isHostHealthy(host), 'Host should be healthy after cooldown');
  console.log('✅ Host recovered after cooldown period');
}

console.log('\n' + '═'.repeat(60));
console.log('✅ All tests passed!');
console.log('═'.repeat(60));
console.log('\nSummary:');
console.log('  - Host pool management: ✅');
console.log('  - Failover logic: ✅');
console.log('  - Active host tracking: ✅');
console.log('  - Cooldown mechanism: ✅');
console.log('  - Multi-pool support: ✅');
