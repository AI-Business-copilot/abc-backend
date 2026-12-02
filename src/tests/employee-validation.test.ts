import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { emailAddress, personName, vietnamesePhone } from "../modules/hr/employees.service";

describe("employee validation", () => {
  it("accepts valid Vietnamese names and rejects digits or special characters", () => {
    assert.equal(personName("  Nguyễn  Văn   A "), "Nguyễn Văn A");
    assert.equal(personName("Phạm Thị Kim Hương"), "Phạm Thị Kim Hương");
    assert.throws(() => personName("Nguyễn Văn A1"));
    assert.throws(() => personName("Nguyễn Văn A@"));
  });

  it("accepts all supported Vietnamese mobile prefixes and rejects invalid ones", () => {
    for (const phone of ["0321234567", "0391234567", "0861234567", "0811234567", "0911234567", "0701234567", "0521234567", "0591234567"]) {
      assert.equal(vietnamesePhone(phone), phone);
    }
    assert.equal(vietnamesePhone("0901 234 567"), "0901234567");
    assert.throws(() => vietnamesePhone("090123456"));
    assert.throws(() => vietnamesePhone("0101234567"));
    assert.throws(() => vietnamesePhone("+84901234567"));
  });

  it("lowercases email and rejects missing at-sign", () => {
    assert.equal(emailAddress("PhamThiKimHuong.11a1@Gmail.COM", true), "phamthikimhuong.11a1@gmail.com");
    assert.equal(emailAddress(undefined), null);
    assert.throws(() => emailAddress("khong-co-email", true));
  });
});
