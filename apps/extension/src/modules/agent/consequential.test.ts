import { describe, expect, it } from "vitest";
import { isConsequential } from "./consequential.ts";

describe("consequential controls", () => {
  it.each([
    "Pay now",
    "Buy now",
    "Complete purchase",
    "Place order",
    "Checkout",
    "Delete repository",
    "Yes, delete it",
    "Remove member",
    "Send message",
    "Post",
    "Post reply",
    "Publish",
    "Transfer ownership",
    "Authorize Octo app",
    "Grant access",
    "Allow",
    "Excluir conta",
    "Finalizar compra",
    "Publicar",
    "Conceder acesso",
    "Permitir",
    "Eliminar cuenta",
    "Enviar mensaje",
    "Realizar pedido",
    "Permitir acceso",
  ])("asks before %j", (name) => {
    expect(isConsequential(name)).toBe(true);
  });

  it.each([
    "Accept all",
    "Accept all cookies",
    "Allow all",
    "Allow all cookies",
    "Allow selection",
    "Reject all",
    "Remove cookies",
    "Next",
    "Continue",
    "OK",
    "Submit",
    "Sign in",
    "New post",
    "Posts",
    "PayPal account",
    "Deleted items",
    "Aceitar todos",
    "Continuar",
    "Siguiente",
    "",
  ])("lets %j through", (name) => {
    expect(isConsequential(name)).toBe(false);
  });
});
