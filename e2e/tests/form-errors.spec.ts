import { expect, shorten, signUpFresh, test } from '../fixtures';

/**
 * A form that comes back with an error keeps what was typed. React 19 clears a form's
 * fields after its action runs, error or not; `lib/submit-form.ts` prevents it.
 */
test('a failed sign-in keeps the email', async ({ page }) => {
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill('someone@links.test');
  await page.getByLabel('Password').fill('not-the-password');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.locator('.form-error')).toBeVisible();
  await expect(page.getByLabel('Email')).toHaveValue('someone@links.test');
});

test('a refused link keeps every field, and a created one clears them', async ({ page }) => {
  await signUpFresh(page, 'keep');
  await page.getByLabel('Destination URL').fill('https://example.com/kept');
  await page.getByText('Custom slug, title, expiry and click limit').click();
  await page.getByLabel('Custom slug').fill('health');
  await page.getByLabel('Title').fill('Typed once');
  await page.getByLabel('Click limit').fill('7');
  await page.getByRole('button', { name: 'Shorten', exact: true }).click();
  await expect(page.locator('.form-error')).toContainText('reserved');
  await expect(page.getByLabel('Destination URL')).toHaveValue('https://example.com/kept');
  await expect(page.getByLabel('Custom slug')).toHaveValue('health');
  await expect(page.getByLabel('Title')).toHaveValue('Typed once');
  await expect(page.getByLabel('Click limit')).toHaveValue('7');

  await page.getByLabel('Custom slug').fill('');
  await page.getByRole('button', { name: 'Shorten', exact: true }).click();
  await expect(page.getByTestId('created-short-url')).toBeVisible();
  await expect(page.getByLabel('Destination URL')).toHaveValue('');
  await expect(page.getByLabel('Title')).toHaveValue('');
});

test('a refused edit keeps what was typed, and a saved one shows the stored link', async ({
  page,
}) => {
  await signUpFresh(page, 'keep-edit');
  const { path } = await shorten(page, 'https://example.com/before');
  await page.goto(path);
  await expect(page.locator('.report[data-ready]')).toBeVisible();
  await page.getByText('Edit link').click();
  await page.getByLabel('Destination').fill('ftp://example.com/typed');
  await page.getByLabel('Title').fill('  Typed once  ');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.locator('.form-error')).toBeVisible();
  await expect(page.getByLabel('Destination')).toHaveValue('ftp://example.com/typed');
  await expect(page.getByLabel('Title')).toHaveValue('  Typed once  ');

  await page.getByLabel('Destination').fill('https://example.com/typed');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Saved' })).toBeVisible();
  await expect(page.getByLabel('Title')).toHaveValue('Typed once');
});
