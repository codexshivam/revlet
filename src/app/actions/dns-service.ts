'use server';

import * as records from '@/lib/dns/records';
import * as zones from '@/lib/dns/zones';
import * as snapshots from '@/lib/dns/snapshots';

export type { OrgDkimConfig } from '@/lib/dns/shared';

export async function listDNSRecords(...args: Parameters<typeof records.listDNSRecords>) {
  return records.listDNSRecords(...args);
}

export async function createDNSRecord(...args: Parameters<typeof records.createDNSRecord>) {
  return records.createDNSRecord(...args);
}

export async function updateDNSRecord(...args: Parameters<typeof records.updateDNSRecord>) {
  return records.updateDNSRecord(...args);
}

export async function deleteDNSRecord(...args: Parameters<typeof records.deleteDNSRecord>) {
  return records.deleteDNSRecord(...args);
}

export async function importZoneFileRecords(...args: Parameters<typeof records.importZoneFileRecords>) {
  return records.importZoneFileRecords(...args);
}

export async function getZoneDetails(...args: Parameters<typeof zones.getZoneDetails>) {
  return zones.getZoneDetails(...args);
}

export async function createZone(...args: Parameters<typeof zones.createZone>) {
  return zones.createZone(...args);
}

export async function verifyAndConnectCloudflareToken(...args: Parameters<typeof zones.verifyAndConnectCloudflareToken>) {
  return zones.verifyAndConnectCloudflareToken(...args);
}

export async function disconnectCloudflareToken(...args: Parameters<typeof zones.disconnectCloudflareToken>) {
  return zones.disconnectCloudflareToken(...args);
}

export async function verifyDnsTokenPermissions(...args: Parameters<typeof zones.verifyDnsTokenPermissions>) {
  return zones.verifyDnsTokenPermissions(...args);
}

export async function createZoneSnapshot(...args: Parameters<typeof snapshots.createZoneSnapshot>) {
  return snapshots.createZoneSnapshot(...args);
}

export async function listZoneSnapshots(...args: Parameters<typeof snapshots.listZoneSnapshots>) {
  return snapshots.listZoneSnapshots(...args);
}

export async function rollbackZoneSnapshot(...args: Parameters<typeof snapshots.rollbackZoneSnapshot>) {
  return snapshots.rollbackZoneSnapshot(...args);
}
