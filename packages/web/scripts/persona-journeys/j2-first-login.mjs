import { randomUUID } from 'node:crypto';
import { assert, button, enrollInBrowser, invitationFrom, launchBrowser, navigate, runJourney, signIn, startHostedStack, startSelfHostedStack } from './harness.mjs';

await runJourney('j2-first-login', 'Workspace Admin', async j => {
  const stack = await startHostedStack({ invitationSeconds: 604800 }); j.cleanup(stack.stop);
  const email = 'acme-admin@example.test';
  const tenant = await stack.fixture.provisioning.provision(randomUUID(), { name: 'Acme Analytics', displayName: 'Acme Analytics', administrator: { email, name: 'Acme admin' } });
  const invitation = invitationFrom(stack);
  assert.match(stack.mail.messages.at(-1).html, /Workspace: Acme Analytics/);
  const browser = await launchBrowser(j), page = await browser.page(stack);
  // Observe user input without retaining passwords, codes, or invitation tokens.
  const tenantIds = [tenant.tenantId];
  const watch = async p => {
    await p.exposeFunction('checkTenantInput', value => { assert.ok(!tenantIds.includes(value), 'Tenant ID must never be typed'); });
    await p.addInitScript(() => document.addEventListener('input', e => { void window.checkTenantInput(e.target.value); }));
  };
  await watch(page);
  await j.step('invitation-entry', page, async () => {
    await page.goto(stack.origin);
    await page.getByRole('heading', { name: 'Sign in', exact: true }).waitFor();
    assert.equal(await page.getByLabel(/tenant id/i).count(), 0);
    assert.equal(await page.getByLabel(/invitation|new password/i).count(), 0);
  });
  let admin;
  await j.step('browser-enrollment', page, async () => {
    admin = await enrollInBrowser(page, stack, invitation, email);
    return 'Mailed invitation opens browser password/TOTP setup; the displayed secret produces a live confirmation, then a fresh code signs in directly to the workspace.';
  });
  await j.step('admin-sign-in', page, async () => {
    await page.locator('.app-shell').waitFor();
    await page.getByLabel('Account', { exact: true }).click();
    assert.equal(await page.locator('.product-header .account-workspace').innerText(), 'Acme Analytics');
    assert.match(await page.locator('.account-menu').innerText(), /Acme admin/);
    await page.getByLabel('Account', { exact: true }).click();
    await j.step('hosted-empty-home', null, async () => {
      await page.getByText('No published dashboards are available to you yet.', { exact: true }).waitFor();
      assert.equal(await page.locator('.chart svg').count(), 0);
      assert.doesNotMatch(await page.locator('main').innerText(), /Pinned synthetic sales|Pinned sample data/);
      return 'The fresh hosted workspace has a real empty dashboard collection.';
    });
    return 'Password + TOTP sign-in went directly to the sole workspace; its name appears in the header Account menu.';
  });
  await j.step('invitations-ui', page, async () => {
    await navigate(page, 'users');
    await page.getByRole('heading', { name: 'Users and invitations', exact: true }).waitFor();
    await j.step('invitation-expiry-copy', null, async () => {
      assert.match(await page.locator('main').innerText(), /7 days/);
      return 'The workspace invitation form states that invitations expire after 7 days.';
    });
    await j.step('admin-invites-reader', null, async () => {
      const form = page.getByRole('form', { name: 'Invite user' });
      await form.getByLabel('Email address', { exact: true }).fill('acme-reader@example.test');
      await form.getByLabel('Display name', { exact: true }).fill('Acme reader');
      await form.getByRole('combobox', { name: 'Role', exact: true }).selectOption('reader_ai');
      await button(page, 'Create invitation').click();
      await page.getByRole('status').filter({ hasText: 'Invitation created.' }).waitFor();
      const link = await page.getByLabel('Single-use invitation link', { exact: true }).inputValue();
      assert.ok(new URL(link).hash === `#invite=${invitationFrom(stack)}`, 'Shared link must carry the mailed invitation');
      await button(page, 'Revoke acme-reader@example.test').waitFor();
      assert.equal(await page.getByRole('button', { name: /^Remove / }).count(), 0);
      // Reload the management view to prove persistence and avoid retaining tokens in captures.
      await navigate(page, 'sample'); await navigate(page, 'users');
      await button(page, 'Revoke acme-reader@example.test').waitFor();
      assert.equal(await page.getByLabel('Single-use invitation link', { exact: true }).count(), 0);
      return 'Workspace administrator created a Reader AI invitation; the pending invitation persists and its single-use link is shown only at creation.';
    });
  });
  const readerPage = await browser.page(stack); await watch(readerPage);
  await j.step('reader-browser-enrollment', readerPage, async () => {
    await enrollInBrowser(readerPage, stack, invitationFrom(stack), 'acme-reader@example.test');
    return 'The invited Reader AI sets a password and confirms the displayed authenticator secret entirely in the browser, then signs in with a fresh code.';
  });
  await j.step('reader-sign-in', readerPage, async () => {
    await readerPage.locator('.app-shell').waitFor();
    assert.equal(await readerPage.locator('#product-navigation').getByRole('link', { name: /^(Analyses|Data)$/ }).count(), 0);
    await readerPage.getByLabel('Account', { exact: true }).click();
    assert.match(await readerPage.locator('.account-menu').innerText(), /Acme reader/);
    assert.doesNotMatch(await readerPage.locator('.account-menu').innerText(), /Acme admin/);
    return 'Browser enrollment and real SignIn establish the reader session in a separate context; author navigation remains unavailable.';
  });
  const second = await stack.fixture.provisioning.provision(randomUUID(), { name: 'Acme Research', displayName: 'Acme Research', administrator: { email, name: 'Acme admin' } });
  tenantIds.push(second.tenantId);
  const accepted = await stack.request('/api/auth/accept', 'POST', { invitationToken: invitationFrom(stack), password: admin.password, code: await admin.code() });
  assert.equal(accepted.status, 200);
  const picker = await browser.page(stack); await watch(picker);
  await j.step('workspace-picker', picker, async () => {
    await signIn(picker, stack, admin);
    await picker.getByRole('heading', { name: 'Choose your workspace', exact: true }).waitFor();
    assert.deepEqual((await picker.locator('.sign-in-workspace-name').allTextContents()).sort(), ['Acme Analytics', 'Acme Research']);
    assert.match(await picker.locator('.sign-in-identity').innerText(), /acme-admin@example.test/);
    assert.equal(await picker.getByLabel(/tenant id/i).count(), 0);
  });
  await j.step('switch-workspace', picker, async () => {
    await picker.getByRole('button', { name: /Acme Research/ }).click(); await picker.locator('.app-shell').waitFor();
    await picker.getByLabel('Account', { exact: true }).click();
    assert.equal(await picker.locator('.product-header .account-workspace').innerText(), 'Acme Research');
  });
  await j.step('renderer-hosted-tenant-blocked', picker, async () => {
    await navigate(picker, 'ai-settings');
    await picker.getByText('Renderer selection is available in self-hosted workspaces only.', { exact: true }).waitFor();
    assert.equal(await picker.getByRole('combobox', { name: 'Renderer', exact: true }).count(), 0);
    const blocked = await stack.request('/api/renderer/config');
    assert.equal(blocked.status, 409); assert.equal(blocked.body.errorCode, 'RENDERER_SELF_HOSTED_ONLY');
    return 'A hosted tenant admin sees the self-hosted-only notice with no renderer control, and the API itself refuses with 409 RENDERER_SELF_HOSTED_ONLY.';
  });
  const selfHosted = await startSelfHostedStack(); j.cleanup(selfHosted.stop);
  const selfPage = await browser.page(selfHosted, selfHosted.tokens.admin);
  await j.step('renderer-setting-self-hosted', selfPage, async () => {
    await selfPage.goto(selfHosted.origin); await selfPage.locator('.app-shell').waitFor();
    await navigate(selfPage, 'ai-settings');
    const section = selfPage.locator('section[aria-labelledby="renderer-settings-title"]');
    await section.getByRole('heading', { name: 'Chart renderer', exact: true }).waitFor();
    const select = section.getByRole('combobox', { name: 'Renderer', exact: true });
    await select.waitFor(); assert.equal(await select.inputValue(), 'echarts');
    const save = button(section, 'Save renderer');
    await select.selectOption('external');
    assert.equal(await save.isDisabled(), true, 'External choice cannot be saved before the licence acknowledgement');
    await section.getByRole('checkbox').check();
    assert.equal(await save.isEnabled(), true);
    await save.click();
    await section.getByRole('status').filter({ hasText: 'Renderer preference saved.' }).waitFor();
    const attested = section.locator('p').filter({ hasText: /^Attested by admin on / });
    await attested.waitFor();
    const saved = await selfHosted.request('/api/renderer/config');
    assert.equal(saved.status, 200); assert.equal(saved.body.revision, 1);
    assert.equal(saved.body.config.renderer, 'external');
    assert.equal(saved.body.config.attestation.attestedBy, 'admin');
    assert.ok(Number.isFinite(Date.parse(saved.body.config.attestation.attestedAt)), 'Attestation carries a timestamp');
    assert.match(await attested.innerText(), new RegExp(`^Attested by admin on ${saved.body.config.attestation.attestedAt.replace(/[.*+?^${'{}'}()|[\]\\]/g, '\\$&')}`));
    const history = await selfHosted.request('/api/v1/workspace/action-history');
    assert.equal(history.status, 200);
    const entries = history.body.items.filter(item => item.action === 'renderer.license.attested');
    assert.equal(entries.length, 1);
    assert.equal(entries[0].actor, 'admin'); assert.equal(entries[0].createdAt, saved.body.config.attestation.attestedAt);
    assert.equal(entries[0].detail.renderer, 'external'); assert.equal(entries[0].detail.revision, 1);
    assert.match(entries[0].detail.notice, /OEM/);
    return 'Self-hosted admin picked the external renderer under Admin → AI provider settings → Chart renderer; saving required the licence acknowledgement, and the choice, saving member ID (admin) and acknowledgement time are recorded in the workspace action history.';
  });
});
