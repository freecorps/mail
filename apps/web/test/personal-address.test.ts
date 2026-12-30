// The personal mailbox address the grant dialog suggests.
import { describe, expect, it } from "vite-plus/test";
import { suggestPersonalAddress } from "@/model/personal-address";

const receiving = ["atendimento.freecorps.com.br", "freecorps.com.br", "groceryops.app"];
const personal = ["heitor@freecorps.com.br", "wolf.stievano@freecorps.com.br"];

describe("personal mailbox address suggestion", () => {
  it("first.last on the domain the other personal mailboxes use, accents dropped", () => {
    expect(suggestPersonalAddress({ name: "Vinícius Pereira Menis", email: "vini@gmail.com", receiving, personal })).toBe(
      "vinicius.menis@freecorps.com.br",
    );
    expect(suggestPersonalAddress({ name: "Wolf", email: "w@x.test", receiving, personal })).toBe("wolf@freecorps.com.br");
  });
  it("their sign-in email when it is already on a receiving domain", () => {
    expect(suggestPersonalAddress({ name: "Ana Lima", email: "Ana@GroceryOps.app", receiving, personal })).toBe("ana@groceryops.app");
    // A + address cannot be a mailbox: made from the name instead.
    expect(suggestPersonalAddress({ name: "Ana Lima", email: "ana+x@groceryops.app", receiving, personal })).toBe(
      "ana.lima@freecorps.com.br",
    );
  });
  it("no name: the sign-in email's local part; no personal mailbox yet: the first receiving domain", () => {
    expect(suggestPersonalAddress({ name: null, email: "joao.silva@gmail.com", receiving, personal: [] })).toBe(
      "joao.silva@atendimento.freecorps.com.br",
    );
  });
  it("nothing to suggest without a receiving domain or anything to name it by", () => {
    expect(suggestPersonalAddress({ name: "Ana", email: null, receiving: [], personal })).toBeNull();
    expect(suggestPersonalAddress({ name: "  ", email: null, receiving, personal })).toBeNull();
  });
});
