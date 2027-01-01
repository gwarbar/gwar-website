// Tests of google_script_code.js with fake Google services. Run: node --test scripts/test-gas.mjs
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import vm from "node:vm"

const code = readFileSync(new URL("../google_script_code.js", import.meta.url), "utf8")
const KEY = "k".repeat(40)
const API = "https://gwarify.example/api"

function load({ gwarify = { code: 200, body: { id: 5, url: "https://gwarify.example/#reservations?id=5", onShift: ["Ania", "Olek"] } }, properties, failMail = () => false, failStore = false, failRead = false } = {}) {
    const mails = []
    const requests = []
    const log = []
    const store = new Map(Object.entries(properties ?? { GWARIFY_URL: API, GWARIFY_KEY: KEY }))
    const context = vm.createContext({
        console: { error: () => {} },
        GmailApp: {
            sendEmail: (to, subject, body, options) => {
                if (failMail(to)) throw new Error("mail failed")
                mails.push({ to, subject, body, options })
                log.push(`mail ${to}`)
            }
        },
        UrlFetchApp: {
            fetch: (url, options) => {
                requests.push({ url, options })
                log.push("gwarify")
                if (gwarify === "down") throw new Error("timeout")
                return { getResponseCode: () => gwarify.code, getContentText: () => JSON.stringify(gwarify.body) }
            }
        },
        PropertiesService: {
            getScriptProperties: () => ({ getProperty: (k) => { if (failRead) throw new Error("properties down"); return store.get(k) ?? null }, setProperty: (k, v) => { if (failStore) throw new Error("quota"); store.set(k, v) } })
        },
        LockService: { getScriptLock: () => ({ waitLock: () => {}, releaseLock: () => {} }) },
        ContentService: { MimeType: { TEXT: "text" }, createTextOutput: (text) => ({ text, setMimeType() { return this } }) },
        Utilities: { getUuid: () => "11111111-2222-3333-4444-555555555555", base64Encode: (s) => Buffer.from(s).toString("base64") }
    })
    vm.runInContext(code, context)
    const post = (data) => context.doPost({ postData: { contents: JSON.stringify(data) } }).text
    const get = (parameter) => context.doGet({ parameter }).text
    return { post, get, mails, requests, log }
}

const guest = { date: "2027-01-08", time: "19:00", name: "Jan Testowy", phone: "600000000", email: "gosc@example.test", pax: "4", comment: "przy oknie" }
const decision = (extra) => ({
    action: "decision", key: KEY, externalId: "abc-1234567890", decision: "confirmed", reason: "", decidedBy: "Ania",
    reservation: { day: "2027-01-08", time: "19:00", partySize: 4, guestName: "Jan Testowy", phone: "600000000", email: "gosc@example.test" },
    ...extra
})
const whatsapp = (body) => decodeURIComponent(body.match(/https:\/\/wa\.me\/\?text=(\S+)/)[1])

test("a new reservation goes to Gwarify, then to the team, then to the guest", () => {
    const script = load()
    assert.equal(script.post(guest), "OK")
    assert.deepEqual(script.log, ["gwarify", "mail gwar@gwar.bar", "mail gosc@example.test"])
    const [{ url, options }] = script.requests
    assert.equal(url, `${API}/website/reservations`)
    assert.equal(options.headers["x-website-key"], KEY)
    assert.equal(options.headers.Authorization, undefined)
    assert.deepEqual(JSON.parse(options.payload), {
        externalId: "11111111-2222-3333-4444-555555555555", day: guest.date, time: guest.time, partySize: 4,
        guestName: guest.name, phone: guest.phone, email: guest.email, notes: guest.comment
    })
    assert.match(script.mails[0].body, /https:\/\/gwarify\.example\/#reservations\?id=5/)
    assert.doesNotMatch(script.mails[0].body, /confirm/)
})

test("the WhatsApp message names the shift, links to Gwarify and asks for a thumbs up", () => {
    const script = load()
    script.post(guest)
    const message = whatsapp(script.mails[0].body)
    assert.match(message, /Na zmianie: Ania, Olek/)
    assert.match(message, /Potwierdź w Gwarify: https:\/\/gwarify\.example\/#reservations\?id=5/)
    assert.match(message, /Po potwierdzeniu daj 👍 pod tą wiadomością$/)
    const empty = load({ gwarify: { code: 200, body: { id: 5, url: "u", onShift: [] } } })
    empty.post(guest)
    assert.doesNotMatch(whatsapp(empty.mails[0].body), /Na zmianie/)
})

test("basic auth is sent when staging needs it", () => {
    const script = load({ properties: { GWARIFY_URL: API, GWARIFY_KEY: KEY, GWARIFY_BASIC_AUTH: "user:pass" } })
    script.post(guest)
    assert.equal(script.requests[0].options.headers.Authorization, "Basic " + Buffer.from("user:pass").toString("base64"))
})

test("when Gwarify does not take it, the team is told and the guest still gets the mail", () => {
    for (const gwarify of ["down", { code: 500, body: {} }]) {
        const script = load({ gwarify })
        assert.equal(script.post(guest), "OK")
        assert.match(script.mails[0].body, /NIE zapisano w Gwarify, wpisz ręcznie/)
        assert.doesNotMatch(whatsapp(script.mails[0].body), /Potwierdź w Gwarify|👍/)
        assert.equal(script.mails[1].subject, "Rezerwacja otrzymana")
    }
})

test("a decision with a wrong key sends nothing", () => {
    const script = load()
    assert.match(script.post(decision({ key: "x".repeat(40) })), /^ERROR/)
    assert.match(load({ properties: {} }).post(decision({ key: undefined })), /^ERROR/)
    assert.equal(script.mails.length, 0)
})

test("a decision mails the guest and the team, once", () => {
    const script = load()
    assert.equal(script.post(decision()), "OK")
    assert.equal(script.post(decision()), "OK")
    assert.deepEqual(script.mails.map((m) => m.to), ["gosc@example.test", "gwar@gwar.bar"])
    assert.equal(script.mails[0].subject, "Rezerwacja potwierdzona")
    assert.match(script.mails[0].body, /2027-01-08 19:00/)
    assert.match(script.mails[1].body, /Ania/)
    assert.match(script.mails[1].body, /Jan Testowy/)
    assert.equal(script.requests.length, 0)
})

test("a rejection carries the reason to the guest and the team", () => {
    const script = load()
    script.post(decision({ decision: "cancelled", reason: "brak miejsc" }))
    assert.equal(script.mails[0].subject, "Rezerwacja odrzucona")
    assert.match(script.mails[0].body, /Powód: brak miejsc/)
    assert.match(script.mails[1].subject, /odrzucona/)
    assert.match(script.mails[1].body, /brak miejsc/)
    const silent = load()
    silent.post(decision({ decision: "cancelled" }))
    assert.doesNotMatch(silent.mails[0].body, /Powód/)
})

test("a failed guest mail is an error and can be retried; a failed team mail is not", () => {
    let fail = true
    const script = load({ failMail: (to) => fail && to === "gosc@example.test" })
    assert.match(script.post(decision()), /^ERROR/)
    assert.equal(script.mails.length, 0)
    fail = false
    assert.equal(script.post(decision()), "OK")
    assert.equal(script.mails.length, 2)
    assert.equal(load({ failMail: (to) => to === "gwar@gwar.bar" }).post(decision()), "OK")
})

test("opening an old confirmation link sends nothing", () => {
    const script = load()
    script.get({ confirm: "1", email: "obcy@example.test", date: "2027-01-08", time: "19:00" })
    assert.equal(script.mails.length, 0)
})

test("once the guest mail is out the answer is never ERROR", () => {
    const script = load({ failStore: true })
    assert.equal(script.post(decision()), "OK")
    assert.equal(script.mails.length, 2)
})

test("whatever goes wrong while saving, both mails still go, at worst without names", () => {
    const broken = load({ failRead: true })
    assert.equal(broken.post(guest), "OK")
    assert.equal(broken.mails.length, 2)
    const odd = load({ gwarify: { code: 200, body: { id: 5, url: "u", onShift: "x" } } })
    assert.equal(odd.post(guest), "OK")
    assert.doesNotMatch(whatsapp(odd.mails[0].body), /Na zmianie/)
})

test("cancelling a confirmed reservation is mailed as a withdrawal", () => {
    const script = load()
    script.post(decision({ decision: "cancelled", reason: "awaria", wasConfirmed: true }))
    assert.equal(script.mails[0].subject, "Rezerwacja odwołana")
    assert.match(script.mails[0].body, /Twoja rezerwacja na 2027-01-08 19:00 została odwołana\./)
    assert.match(script.mails[0].body, /Powód: awaria/)
    assert.doesNotMatch(script.mails[0].body, /nie możemy przyjąć/)
    assert.match(script.mails[1].subject, /odwołana/)
})
