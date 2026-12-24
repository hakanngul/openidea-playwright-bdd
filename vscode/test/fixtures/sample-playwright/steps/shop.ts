import { createBdd } from 'playwright-bdd';

const { Given, When, Then } = createBdd();

Given('I open the shop', async () => {});

Given('I have {int} apples in my basket', async () => {});

When('I add {string} to the basket', async () => {});

When(/^I remove the (\w+) from the basket$/, async () => {});

Then('the basket shows {int} items', async () => {});

When('I leave the basket open', async () => {});

Then('the basket is broken', async () => {
  throw new Error('the basket is broken');
});
