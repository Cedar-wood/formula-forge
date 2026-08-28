# Formula Forge

Estrai figure, tabelle e formule dai PDF in Zotero.

[English](../README.md) | [简体中文](README.zh-CN.md) | [Italiano](README.it-IT.md) | [Русский](README.ru-RU.md) | [日本語](README.ja-JP.md) | [Español](README.es-ES.md)

Formula Forge rileva figure, tabelle, formule isolate, didascalie e note a piè di tabella. Lettura, rendering e rilevamento del layout PDF vengono eseguiti localmente con il modello incluso nel plugin.

## Funzioni

- Analizza i PDF localmente, senza caricare pagine o scaricare un modello durante l'esecuzione.
- Mostra i risultati in un pannello Reader dedicato, con filtri per tipo combinabili che nascondono i tipi non disponibili e con l'avanzamento dell'analisi.
- Consente di copiare, salvare o fissare immagini; modificare le didascalie o correggere i ritagli in una finestra adattata alla pagina PDF; aprire la pagina PDF; aggiungere a una nota o eliminare il risultato.
- Raccoglie i risultati di più documenti nella **Libreria Formula Forge**, con filtri per documento, anno, categoria, tipo e didascalia. Consente di alternare tra la vista a cascata e le colonne per documento memorizzando la scelta; nelle colonne i risultati mantengono un ordine stabile per pagina e sono disposti in righe di confronto allineate, facoltativamente denominate. Trascina le intestazioni per riordinare le colonne e le schede all'interno di un documento per riorganizzare le righe, oppure fai clic con il pulsante destro su un'immagine per aggiungerla a un gruppo di confronto. Quando un documento contribuisce con più immagini a un gruppo, la cella mostra un'immagine principale e miniature a sinistra; seleziona una miniatura per renderla principale. Sciogli un gruppo per rimuovere la relativa riga di confronto e usa il controllo di scala nella barra degli strumenti per ridimensionare tutte le anteprime.
- Analizza in batch elementi della libreria o allegati PDF e, facoltativamente, crea note o annotazioni Zotero.
- Traduce le didascalie quando Zotero PDF Translate è installato.
- Riconosce facoltativamente il LaTeX con profili BYOK OpenAI-compatible o Anthropic. Ogni riconoscimento indipendente aggiunge un candidato distinto; la revisione del modello può solo accettare, rifiutare, astenersi o proporre una correzione, mentre l'approvazione finale è sempre umana. KaTeX e CodeMirror offrono anteprima e modifica locali.
- Crea note Zotero con immagini PNG incorporate che rimandano al PDF di origine.
- Facoltativamente duplica i risultati locali come annotazioni immagine Zotero per sincronizzazione e interoperabilità.
- Interfaccia in inglese, cinese semplificato, italiano e russo.

## Requisiti

- Zotero 10.
- L'XPI locale di Formula Forge in `build/formula-forge.xpi`.
- Solo per l'OCR delle formule: rete, un endpoint di modello compatibile e una chiave API personale del provider (BYOK).

Java e `pdffigures2.jar` non sono necessari.

## Installazione

1. Esegui `npm run build` nella radice del repository e trova `build/formula-forge.xpi`.
2. In Zotero apri `Strumenti > Plugin`, scegli l'installazione da file e seleziona l'XPI.
3. Riavvia Zotero se richiesto.

Formula Forge non dispone attualmente di un canale di aggiornamento automatico. Zotero 10 richiede un `update_url` nel manifest di installazione, quindi l’XPI usa il segnaposto riservato e non instradabile `https://formula-forge.invalid/update.json`; a tale indirizzo non viene pubblicato alcun manifest di aggiornamento. Installa manualmente ogni nuova build dopo aver esaminato il sorgente e conservato un backup dei dati locali.

## Punti di accesso

- **Reader PDF:** Apri un PDF, seleziona l'icona Formula Forge nella barra laterale sinistra e avvia l'analisi di figure, tabelle e formule.
- **Libreria di figure:** Apri `Strumenti > Libreria Formula Forge` per esplorare i risultati di più documenti. Fai doppio clic su una scheda per aprire il PDF di origine.
- **Elaborazione batch:** Seleziona elementi della libreria o allegati PDF, fai clic con il pulsante destro e apri `Formula Forge >` per analizzare, aggiungere risultati alle note o creare annotazioni.
- **Formula Review:** Apri `Strumenti > Formula Review` per filtrare i casi non revisionati, da correggere, approvati, rifiutati o obsoleti; confronta i candidati, modifica il LaTeX e salva un'approvazione o un rifiuto umano.
- **Preferenze:** Apri il pannello delle preferenze Formula Forge per gestire il modello integrato, la sincronizzazione delle annotazioni e i profili OpenAI-compatible o Anthropic, oppure per aprire direttamente la Libreria di figure. Usa **Converti formule esistenti** per riconoscere le formule non memorizzate in tutte le librerie.

## Privacy

Analisi, rendering, rilevamento del layout e archiviazione dei risultati rimangono sul computer. I risultati locali non usano Zotero Sync a meno che non venga attivata la duplicazione come annotazioni.

L'OCR delle formule è facoltativo. La convalida del profilo e i lavori sulle formule contattano l'endpoint configurato; il riconoscimento invia ritagli PNG, mai intere pagine PDF, e la revisione del modello invia anche il candidato selezionato. I profili contengono solo un `credentialRef`, mai la chiave. Il plugin usa l'archivio credenziali sicuro di Zotero solo dopo una prova reale di scrittura e lettura; in caso contrario conserva la chiave nella memoria della sessione e va reinserita dopo il riavvio. Formula Forge usa il ramo di preferenze `extensions.zotero.formulaforge`, la directory dei risultati `formula-forge/results` e uno spazio credenziali indipendenti; non legge né migra automaticamente la configurazione del componente aggiuntivo originale. Il provider può applicare costi.

## Documentazione

- [Architettura](ARCHITECTURE.md)
- [Licenza AGPL-3.0-or-later](../LICENSE)
