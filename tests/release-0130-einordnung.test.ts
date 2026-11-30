// 0.13.0, Praxis-Befund B1 und Abschnitt 2 des Plans (DE/FR/IT ohne neues Write als Read).
// Auslöser: Am Praxis-Server galt `datei_holen` («Bild, Video, Schrift oder PDF von einer Web-Adresse in die Website laden»)
// ohne Flags als Lese-Tool, weil «holen» ein starkes Lese-Verb war. Das war der erste Write-als-Read-Fall an einem echten Server.
import { describe, it, expect } from "vitest";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { classifyUpstreamTool } from "../src/proxy/interceptor.js";
import { classifyByVerbWords, isKnownVerbWord } from "../src/proxy/verb-words.js";
import { describesWriting, descriptionOpensWithWriteVerb } from "../src/proxy/classification-doubt.js";

const cfg = { writeToolPatterns: [] as string[], readToolPatterns: [] as string[] };
const cls = (name: string, description?: string): string =>
  classifyUpstreamTool({ name, ...(description ? { description } : {}), inputSchema: { type: "object", properties: {} } } as Tool, cfg).class;

describe("B1: mehrdeutige Verben führen nie zu «read»", () => {
  it("datei_holen (Praxis-Server) ist nicht mehr Read, mit und ohne Beschreibung", () => {
    expect(cls("datei_holen")).toBe("unclassified");
    expect(cls("datei_holen", "Bild, Video, Schrift oder PDF von einer Web-Adresse in die Website laden (z.B. Logo von der alten Seite).")).toBe("unclassified");
  });
  it.each([
    "rechnung_holen", "holen_rechnung", "daten_laden", "datei_herunterladen", "recuperer_facture", "facture_recuperer",
    "charger_fichier", "telecharger_facture", "caricare_file", "scaricare_fattura", "ordinare_prodotti", "HolenRechnung",
  ])("%s ist nie Read", (name) => {
    expect(cls(name)).not.toBe("read");
    expect(classifyByVerbWords(name)).not.toBe("read");
  });
  it("ein mehrdeutiges Verb neben einem Schreib-Verb bleibt Write («holen_und_speichern»)", () => {
    expect(cls("datei_holen_und_speichern")).toBe("write");
  });
  it("ein mehrdeutiges Verb neben einem Lese-Verb ist kein Read («liste_laden_und_anzeigen»)", () => {
    expect(classifyByVerbWords("liste_laden_anzeigen")).toBe("unclassified");
  });
  it("die anderen deutschen und französischen Lese-Verben bleiben Read", () => {
    expect(cls("rechnungen_auflisten")).toBe("read");
    expect(cls("datenbank_lesen")).toBe("read");
    expect(cls("lister_factures")).toBe("read");
    expect(cls("consulter_offre")).toBe("read");
  });
});

describe("Deutsch: neue Schreib-Verben (Praxis-Server, Menge C)", () => {
  it.each([
    "projekt_wechseln", "baustein_einfuegen", "baustein_einfügen", "live_schalten", "kundenvorschau_teilen",
    "datenbank_zurueckholen", "live_zurückholen", "datei_uebernehmen", "medien_optimieren", "schrift_einbinden",
    "adresse_ergaenzen", "zahlung_umstellen", "schluessel_hinterlegen", "stand_einspielen",
  ])("%s ist Write", (name) => {
    expect(cls(name)).toBe("write");
  });
  it("zurueckholen ist ein Wort für sich (kein «holen»)", () => {
    expect(classifyByVerbWords("live_zurueckholen")).toBe("write");
  });
});

describe("Italienisch", () => {
  it.each(["creare_fattura", "fattura_eliminare", "aggiornare_cliente", "inviare_messaggio", "prenotare_tavolo", "salvare_documento", "eseguire_pagamento"])("%s ist Write", (name) => {
    expect(cls(name)).toBe("write");
  });
  it.each(["leggere_fattura", "elencare_clienti", "cercare_prodotto", "visualizzare_ordine", "mostrare_conto", "trovare_cliente"])("%s ist Read", (name) => {
    expect(cls(name)).toBe("read");
  });
  it("ein italienischer Lese-Name, dessen Beschreibung schreibt, ist nicht Read", () => {
    expect(cls("leggere_messaggio", "Liest die Nachricht und löscht sie danach.")).not.toBe("read");
  });
});

describe("Beschreibung: deutscher Infinitiv am Satzende und trennbare Verben", () => {
  it("seo_dateien (Praxis-Server): «… erzeugen und canonical ergänzen.» hebt den Namen ohne Verb auf Write", () => {
    expect(cls("seo_dateien", "sitemap.xml, robots.txt (Regeln je Bot-Art) und llms.txt erzeugen und canonical ergänzen. Geschieht beim Live-Schalten automatisch.")).toBe("write");
    expect(descriptionOpensWithWriteVerb("Neues Projekt (Website) aus einer Vorlage anlegen.")).toBe(true);
  });
  it("ein gross geschriebenes Nomen am Satzende ist kein Infinitiv («Zahlen»)", () => {
    expect(describesWriting("Zeigt die wichtigsten Zahlen")).toBeNull();
    expect(descriptionOpensWithWriteVerb("Die wichtigsten Zahlen.")).toBe(false);
  });
  it("verneint zählt nicht («Nichts löschen.»)", () => {
    expect(describesWriting("Nichts löschen")).toBeNull();
  });
  it("trennbare Verben: «Lädt die Datei hoch», «Spielt den Stand ein» schreiben; «Gibt … zurück», «Zeigt … an» nicht", () => {
    expect(describesWriting("Lädt die Datei auf den Server hoch.")).not.toBeNull();
    expect(describesWriting("Spielt den gesicherten Stand wieder ein.")).not.toBeNull();
    expect(describesWriting("Gibt die Liste der Projekte zurück.")).toBeNull();
    expect(describesWriting("Zeigt die Liste der Projekte an.")).toBeNull();
    expect(descriptionOpensWithWriteVerb("Lädt die Datei auf den Server hoch.")).toBe(true);
  });
  it("ein Lese-Name, dessen Beschreibung mit einem Infinitiv am Ende schreibt, ist nicht Read (die Beschreibung hebt auf Write)", () => {
    expect(cls("rechnungen_anzeigen", "Offene Rechnungen mit Betrag und Fälligkeit anzeigen.")).toBe("read");
    expect(cls("rechnungen_anzeigen", "Offene Rechnungen anzeigen und danach archivieren.")).toBe("write");
  });
  it("«holt» eröffnet keine Lese-Beschreibung mehr (mehrdeutig): kein Veto gegen einen Schreib-Namen", () => {
    expect(cls("datei_speichern", "Holt die Datei von der Adresse und legt sie in der Website ab.")).toBe("write");
  });
});

describe("Hilfsfunktion für das Gutachten: bekannte Verben aller Sprachen", () => {
  it.each(["create", "eintragen", "einfuegen", "lesen", "holen", "supprimer", "creare", "leggere", "get"])("%s ist ein Verb", (w) => {
    expect(isKnownVerbWord(w)).toBe(true);
  });
  it.each(["kunde", "projekt", "booking", "fattura", "datei"])("%s ist kein Verb", (w) => {
    expect(isKnownVerbWord(w)).toBe(false);
  });
});
