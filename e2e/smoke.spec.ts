import { expect, test, type Page } from "@playwright/test";

const person = {
  name: "Example Person",
  email: "person@example.com",
  password: "example-password-1",
};

/** Whatever the browser refuses or reports as broken fails the test, CSP violations included. */
function collectProblems(page: Page) {
  const problems: string[] = [];
  const report = (text: string) =>
    problems.push(`${new URL(page.url()).pathname}: ${text}`);
  page.on("console", (message) => {
    if (message.type() === "error") report(message.text());
  });
  page.on("pageerror", (error) => report(error.message));
  return problems;
}

function bankCsv() {
  const today = new Date();
  const iso = (daysAgo: number) =>
    new Date(today.getTime() - daysAgo * 86_400_000).toLocaleDateString(
      "en-CA",
    );
  const [first, second] = [iso(1), iso(0)];
  return `Account:,Everyday
Transaction Date,Details,Withdrawal,Deposit,Balance
${first},SALARY EXAMPLE CORP,,"3,000.00","3,100.00"
${second},FAIRPRICE TAMPINES,45.50,,"3,054.50"
${second},KOPITIAM,4.50,,"3,050.00"
`;
}

test("set up, import a statement, review it, save it and budget for it", async ({
  page,
}) => {
  const problems = collectProblems(page);

  const landing = await page.goto("/setup");
  const headers = landing!.headers();
  expect(headers["content-security-policy"]).toContain("'nonce-");
  expect(headers["content-security-policy"]).toContain(
    "frame-ancestors 'none'",
  );
  expect(headers["x-powered-by"]).toBeUndefined();

  await test.step("create the first account", async () => {
    await page.getByLabel("Setup token").fill(process.env.E2E_SETUP_TOKEN!);
    await page.getByLabel("Name").fill(person.name);
    await page.getByLabel("Email").fill(person.email);
    await page.locator("#password").fill(person.password);
    await page.locator("#confirm").fill(person.password);
    await page.locator("button[type=submit]").click();
    await expect(page).toHaveURL(/\/settings/);
  });

  await test.step("add a bank account", async () => {
    await page.goto("/accounts");
    await page.getByRole("button", { name: "Add account" }).first().click();
    const drawer = page.getByRole("dialog");
    await drawer.getByRole("button", { name: /Bank & cards/ }).click();
    await drawer.locator("#account-name").fill("Everyday savings");
    await drawer.locator("button[type=submit]").click();
    // Saving offers to record a balance next; the statement will bring one.
    const balance = page.getByRole("dialog", { name: "Add entry" });
    await balance.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByRole("dialog")).toBeHidden();
    await expect(
      page.getByRole("heading", { name: "Everyday savings" }),
    ).toBeVisible();
  });

  await test.step("import a CSV statement", async () => {
    await page.goto("/imports");
    await page.getByRole("button", { name: /Everyday savings/ }).click();
    await page.locator("input[type=file]").setInputFiles({
      name: "statement.csv",
      // As Windows reports it.
      mimeType: "application/vnd.ms-excel",
      buffer: Buffer.from(bankCsv()),
    });
    const drawer = page.getByRole("dialog", { name: "Check the columns" });
    await expect(drawer.getByText("SALARY EXAMPLE CORP").last()).toBeVisible();
    await drawer.getByRole("button", { name: "Review 3 rows" }).click();
    await expect(page).toHaveURL(/\/imports\/[0-9a-f-]{36}/);
  });

  await test.step("review and save", async () => {
    await expect(page.getByText("KOPITIAM").first()).toBeVisible();
    // The running balance gives an opening and closing balance that add up.
    await expect(page.getByText("Saved records will balance")).toBeVisible();
    await page.getByRole("button", { name: /to Everyday savings/ }).click();
    await page.getByRole("link", { name: "See them in Spending" }).click();
  });

  await test.step("see it in Spending and set a budget", async () => {
    await expect(page).toHaveURL(/\/spending/);
    await page.getByLabel("Search transactions").fill("fairprice");
    await expect(
      page.getByRole("button", { name: "FAIRPRICE TAMPINES" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Set a budget" }).click();
    const drawer = page.getByRole("dialog", { name: "Edit budgets" });
    await drawer.getByLabel("Budget for").click();
    await drawer.getByRole("option", { name: "All spending" }).click();
    await drawer.getByLabel("Monthly amount").fill("1000");
    await drawer.getByRole("button", { name: "Add budget" }).click();
    await drawer.getByRole("button", { name: "Done" }).click();
    await expect(
      page.getByRole("meter", { name: "All spending" }),
    ).toBeVisible();
  });

  await test.step("every page opens without a browser error", async () => {
    for (const path of [
      "/",
      "/accounts",
      "/portfolio",
      "/portfolio/activity",
      "/cash-flow",
      "/workspaces",
      "/settings",
      "/admin",
      "/admin/institutions",
      "/admin/categories",
      "/admin/data",
    ]) {
      const response = await page.goto(path);
      expect(response!.status(), path).toBe(200);
      await page.waitForLoadState("networkidle");
      await expect(page.locator("h1").first()).toBeVisible();
    }
  });

  await test.step("sign out and in again", async () => {
    await page.getByRole("button", { name: "Sign out" }).first().click();
    await expect(page).toHaveURL(/\/sign-in/);
    await page.getByRole("button", { name: "Sign in" }).first().click();
    const form = page.getByRole("dialog");
    await form.getByLabel("Email").fill(person.email);
    await form.locator("input[type=password]").fill(person.password);
    await form.locator("button[type=submit]").click();
    await expect(page).not.toHaveURL(/\/sign-in/);
    await page.goto("/accounts");
    await expect(
      page.getByRole("link", { name: "Everyday savings" }),
    ).toBeVisible();
  });

  expect(problems).toEqual([]);
});
