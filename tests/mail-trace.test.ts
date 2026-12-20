import test from 'node:test';
import assert from 'node:assert/strict';
import { projectTrace } from '../src/lib/mail-trace';
import { resolveEmailSection, emailSlugToTab } from '../src/lib/org-routes';

const data = {
  recipients: ['a@example.test', 'blind@example.test'],
  recipientStatus: [{email:'a@example.test',state:'delivered',providerEvent:'Delivery'}],
  deliveryEvents: [{kind:'Delivery', indexes:[0], at:'2026-12-01T12:00:00Z'}],
  subject:'sensitive', bodyText:'sensitive', metadata:{target:'sensitive'}, smtpMessage:'sensitive',
};
test('trace projects only known visible recipients and fixed status labels', () => {
  const trace = projectTrace('outbound','test',{...data,visibleRecipients:['a@example.test','foreign@example.test']});
  assert.equal(trace.recipients.length,1);
  assert.equal(trace.recipients[0].events[0].label,'Accepted by remote server');
  assert.doesNotMatch(JSON.stringify(trace),/blind|foreign|sensitive/);
});
test('legacy envelopes, quarantine and audit data never expose recipient lists or bodies', () => {
  for (const source of ['outbound','quarantine','audit'] as const)
    assert.doesNotMatch(JSON.stringify(projectTrace(source,'id',data)),/example.test|sensitive/);
  assert.equal(resolveEmailSection(emailSlugToTab('logs')).section,'logs');
});

import { dangerousAttachment } from '../src/lib/attachment-safety';
test('attachment policy normalizes filenames and checks MIME independently', () => {
  for (const name of ['invoice.pdf.EXE. ', 'invoice.ｅｘｅ','report\u202Etxt.pdf', 'script.ps1'])
    assert.equal(dangerousAttachment({name}), true);
  assert.ok(dangerousAttachment({name:'photo.jpg', type:'application/x-msdownload'}));
  assert.ok(!dangerousAttachment({name:'budget.2026.xlsx'}));
});

import { offboardingAddresses, retainedMembers, canRunScheduled } from '../src/lib/email/offboarding';
test('offboarding removes primary and alias grants without touching other users', () => {
  const addresses = offboardingAddresses('a@example.test', ['b@example.test'], 'example.test');
  const remaining = retainedMembers(['A@example.test','b@example.test','c@example.test'], m => m, addresses);
  assert.deepEqual(remaining, ['c@example.test']);
  assert.throws(() => offboardingAddresses('a@example.test', ['b@other.test'], 'example.test'));
});
test('reactivation cannot resurrect a scheduled send from before offboarding', () => {
  const actor = { status: 'active', primaryEmail: 'a@example.test', offboardedAt: '2026-01-02' };
  const job = { ownerEmail: actor.primaryEmail, createdAt: '2026-01-03' };
  assert.ok(canRunScheduled(actor, job));
  assert.ok(!canRunScheduled(actor, {...job, createdAt:'2026-01-01'}));
  assert.ok(!canRunScheduled({...actor, status:'suspended'}, job));
});

import { detachOrganization } from '../src/lib/email/offboarding';
test('offboarding removes only the selected organization and preserves independent roles',()=>{
  const data={organizationIds:['a','b'],orgPermissions:{a:['Org: Admin'],b:['HelpDesk: Admin']}};
  const patch=detachOrganization(data,'a')!;
  assert.deepEqual(patch.organizationIds,['b']);
  assert.deepEqual(patch.permissions,['HelpDesk: Admin']);
  assert.equal(patch.accessMode,'services');
  assert.equal(detachOrganization(patch,'b'),null);
  assert.throws(()=>detachOrganization(data,'c'));
  assert.throws(()=>detachOrganization({organizationIds:['a','b']},'a'));
});
