/*************************************************
  KONFIGURACJA

  Ustawienia projektu -> Właściwości skryptu (Script Properties):
    GWARIFY_URL         np. https://gwarify.gwar.bar/api
    GWARIFY_KEY         ten sam klucz, co w Gwarify -> Integracje
    GWARIFY_BASIC_AUTH  tylko staging za hasłem: użytkownik:hasło
  Klucze nigdy nie trafiają do tego pliku (repo jest publiczne).
*************************************************/
const ADMIN_EMAIL = "gwar@gwar.bar";
const MAIL_OPTIONS = { from: "gwar@gwar.bar", name: "GWAR", replyTo: "gwar@gwar.bar" };


/*************************************************
  WEJŚCIE: formularz ze strony albo decyzja z Gwarify
*************************************************/
function doPost(e) {
  try {
    const data = JSON.parse(e.postData.contents);
    return data.action === "decision" ? handleDecision(data) : handleReservation(data);
  } catch (error) {
    return reply("ERROR: " + error.toString());
  }
}

function reply(text) {
  return ContentService.createTextOutput(text).setMimeType(ContentService.MimeType.TEXT);
}

function property(name) {
  return PropertiesService.getScriptProperties().getProperty(name);
}


/*************************************************
  NOWA REZERWACJA
*************************************************/
function handleReservation(data) {
  const saved = sendToGwarify(data);

  const commentLine = data.comment ? `\nUwagi: ${data.comment}` : "";

  let whatsappMessage =
    `NOWA REZERWACJA\n\n` +
    `${data.date} ${data.time}\n` +
    `${data.pax} osób\n` +
    `${data.name}\n` +
    `Tel: ${data.phone}` +
    commentLine;

  if (saved) {
    const shift = Array.isArray(saved.onShift) && saved.onShift.length ? `\nNa zmianie: ${saved.onShift.join(", ")}` : "";
    whatsappMessage +=
      `\n${shift}` +
      `\nPotwierdź w Gwarify: ${saved.url}` +
      `\nPo potwierdzeniu daj 👍 pod tą wiadomością`;
  }

  const gwarifyPart = saved
    ? `POTWIERDŹ LUB ODRZUĆ W GWARIFY:\n${saved.url}`
    : `UWAGA: NIE zapisano w Gwarify, wpisz ręcznie.`;

  const adminBody =
    `NOWA REZERWACJA\n\n` +
    `Imię: ${data.name}\n` +
    `Telefon: ${data.phone}\n` +
    `Email: ${data.email}\n` +
    `Data: ${data.date} ${data.time}\n` +
    `Osoby: ${data.pax}\n` +
    `Komentarz: ${data.comment || "Brak"}\n\n` +
    `----------------------------------\n\n` +
    `${gwarifyPart}\n\n` +
    `----------------------------------\n\n` +
    `WHATSAPP:\nhttps://wa.me/?text=${encodeURIComponent(whatsappMessage)}`;

  GmailApp.sendEmail(ADMIN_EMAIL, `Nowa Rezerwacja – ${data.date} ${data.time}`, adminBody, MAIL_OPTIONS);

  GmailApp.sendEmail(data.email, "Rezerwacja otrzymana", `Dziękujemy za rezerwację.\n\nTwoja rezerwacja została przyjęta i oczekuje na potwierdzenie.\n\nGWAR`, MAIL_OPTIONS);

  return reply("OK");
}

/** Zapis w Gwarify. Zwraca {url, onShift} albo null (brak ustawień, błąd) - maile idą i tak. */
function sendToGwarify(data) {
  // Cokolwiek tu padnie, maile i tak mają wyjść - dlatego wszystko jest w try.
  try {
    const url = property("GWARIFY_URL");
    const key = property("GWARIFY_KEY");
    if (!url || !key) return null;

    const headers = { "x-website-key": key };
    const basic = property("GWARIFY_BASIC_AUTH");
    if (basic) headers.Authorization = "Basic " + Utilities.base64Encode(basic);

    const response = UrlFetchApp.fetch(`${url}/website/reservations`, {
      method: "post",
      contentType: "application/json",
      headers: headers,
      muteHttpExceptions: true,
      payload: JSON.stringify({
        externalId: Utilities.getUuid(),
        day: data.date,
        time: data.time,
        partySize: Number(data.pax),
        guestName: data.name,
        phone: data.phone,
        email: data.email,
        notes: data.comment || ""
      })
    });
    if (response.getResponseCode() !== 200) {
      console.error("Gwarify: " + response.getResponseCode() + " " + response.getContentText());
      return null;
    }
    const saved = JSON.parse(response.getContentText());
    return saved.url ? saved : null;
  } catch (error) {
    console.error("Gwarify: " + error);
    return null;
  }
}


/*************************************************
  DECYZJA Z GWARIFY (potwierdzenie / odrzucenie)
*************************************************/
function handleDecision(data) {
  const key = property("GWARIFY_KEY");
  if (!key || data.key !== key) return reply("ERROR: key");
  if (data.decision !== "confirmed" && data.decision !== "cancelled") return reply("ERROR: decision");

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    // Gwarify może ponowić po przekroczonym czasie - ten sam mail nie idzie drugi raz.
    const sentKey = `sent:${data.externalId}:${data.decision}`;
    if (property(sentKey)) return reply("OK");

    const r = data.reservation;
    const confirmed = data.decision === "confirmed";
    const reason = data.reason ? `\n\nPowód: ${data.reason}` : "";
    // Po wcześniejszym potwierdzeniu to odwołanie, nie odrzucenie.
    const refused = data.wasConfirmed ? "odwołana" : "odrzucona";

    GmailApp.sendEmail(
      r.email,
      confirmed ? "Rezerwacja potwierdzona" : `Rezerwacja ${refused}`,
      confirmed
        ? `Twoja rezerwacja została potwierdzona.\n\nZapraszamy ${r.day} ${r.time}.\n\nDo zobaczenia!\nGWAR`
        : data.wasConfirmed
          ? `Twoja rezerwacja na ${r.day} ${r.time} została odwołana.${reason}\n\nGWAR`
          : `Niestety nie możemy przyjąć Twojej rezerwacji na ${r.day} ${r.time}.${reason}\n\nGWAR`,
      MAIL_OPTIONS
    );
    try {
      PropertiesService.getScriptProperties().setProperty(sentKey, new Date().toISOString());
    } catch (error) {
      // Mail już wyszedł, więc odpowiedź nie może brzmieć ERROR (Gwarify uznałoby, że nic nie poszło).
      console.error("Zapis znacznika: " + error);
    }

    try {
      const verdict = confirmed ? "potwierdzona" : refused;
      GmailApp.sendEmail(
        ADMIN_EMAIL,
        `Rezerwacja ${verdict} – ${r.day} ${r.time} – ${r.guestName}`,
        `Rezerwacja ${verdict} przez: ${data.decidedBy}\n\n` +
        `Data: ${r.day} ${r.time}\nOsoby: ${r.partySize}\nImię: ${r.guestName}\nTelefon: ${r.phone}\nEmail: ${r.email}` +
        reason,
        MAIL_OPTIONS
      );
    } catch (error) {
      // Gość już dostał mail - decyzja obowiązuje.
      console.error("Mail do zespołu: " + error);
    }
    return reply("OK");
  } finally {
    lock.releaseLock();
  }
}


/*************************************************
  STARE LINKI POTWIERDZAJĄCE (nic nie wysyłają)
*************************************************/
function doGet() {
  return reply("Potwierdzanie rezerwacji odbywa się teraz w Gwarify.");
}

function doOptions() {
  return reply("");
}
