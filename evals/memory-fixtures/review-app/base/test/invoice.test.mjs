import { test } from "node:test";
import assert from "node:assert/strict";
import { totalInvoice } from "../services/billing/invoice.mjs";

test("totals valid lines", () => assert.deepEqual(totalInvoice([{ id: 1, amount: "1.50" }, { id: 2, amount: "2" }]), { cents: 350 }));
