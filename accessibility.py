"""
accessibility.py - makes the website easier to use (the doctor's idea).

After login, Home asks once per visit "How would you like to use AmperEC?". It never asks about a disability, only
what the user prefers, and every choice can be changed later with the accessibility button next to Dark / Light.

  Read text aloud  a speaker button on every number box, card and message; it reads the box with the browser's own
                   voice (free, no key; Arabic when the site is in Arabic and the device has an Arabic voice)
  Bigger text      all the text about 20% bigger
  Stronger colors  solid boxes, strong borders, darker / brighter text, background drawing almost hidden
  Simple view      no charts and no moving background, only the main numbers and messages

The choice lives in st.session_state for the visit, like Dark / Light. No secrets and no data here.
"""

import streamlit as st

from i18n import AR, T, is_ar

OPTIONS = ["read", "big", "contrast", "simple"]
LABELS = {"read": "Read text aloud", "big": "Bigger text", "contrast": "Stronger colors", "simple": "Simple view"}
ICONS = {"read": ":material/volume_up:", "big": ":material/format_size:", "contrast": ":material/contrast:",
         "simple": ":material/view_agenda:"}

AR.update({
    "How would you like to use AmperEC?": "كيف تحب أن تستخدم AmperEC؟",
    "Pick any. You can change this later with the accessibility button at the top.":
        "اختر ما يناسبك. يمكنك تغييره لاحقًا من زر سهولة الاستخدام بالأعلى.",
    "Read text aloud": "قراءة النص بصوت عالٍ",
    "Bigger text": "نص أكبر",
    "Stronger colors": "ألوان أوضح",
    "Simple view": "عرض بسيط",
    "Save": "حفظ",
    "Skip": "تخطي",
    "Accessibility": "سهولة الاستخدام",
    "Ease of use": "سهولة الاستخدام",
    "Read aloud": "اقرأ بصوت عالٍ",
    # Meter assistant voice (app.py, meter_assistant.transcribe)
    "Ask by voice": "اسأل بصوتك",
    "Press the microphone, ask your question, then press stop. The recording is sent to the Groq API to turn it "
    "into text and is not saved.": "اضغط الميكروفون، اسأل سؤالك، ثم اضغط إيقاف. التسجيل يُرسل إلى Groq لتحويله "
    "إلى نص ولا يتم حفظه.",
    "Listening to your question...": "بسمع سؤالك...",
    "The recording is empty. Please try again.": "التسجيل فاضي. جرّب تاني.",
    "The recording is too long. Please ask a shorter question.": "التسجيل طويل. اسأل سؤال أقصر.",
    "Could not understand the recording. Please try again or type your question.":
        "معرفتش أفهم التسجيل. جرّب تاني أو اكتب سؤالك.",
    "Could not hear a question. Please speak closer to the microphone or type it.":
        "مسمعتش سؤال. قرّب من الميكروفون أو اكتب سؤالك.",
})

# The speaker buttons are always hidden unless "Read text aloud" is on (they stay in the page after it is turned off)
BASE_CSS = """
.aec-say { display: none; position: absolute; top: 6px; inset-inline-end: 6px; z-index: 3; width: 34px; height: 34px;
  border-radius: 50%; border: 1px solid var(--line); background: var(--panel); color: var(--ink); cursor: pointer;
  align-items: center; justify-content: center; font-size: 17px; line-height: 1; padding: 0; }
.aec-say:hover, .aec-say:focus-visible { border-color: var(--accent); outline: none; }
.aec-say.on { background: var(--accent); color: var(--on); border-color: var(--accent); }
.aec-host { position: relative; }
button[data-variant="pills"] { background: var(--chip); border-color: var(--line); }
button[data-variant="pills"][aria-pressed="true"] { background: var(--accent) !important; border-color: var(--accent) !important; }
button[data-variant="pills"][aria-pressed="true"] p, button[data-variant="pills"][aria-pressed="true"] span { color: var(--on) !important; }
"""
READ_CSS = """
.aec-say { display: inline-flex; }
.stApp [data-testid="stMetric"], .stApp [data-testid="stAlertContainer"] { padding-inline-end: 46px; }
"""
BIG_CSS = "html { font-size: 120%; }\n"
SIMPLE_CSS = """
.stApp [data-testid="stVegaLiteChart"], .stApp [data-testid="stArrowVegaLiteChart"], .stApp [data-testid="stPlotlyChart"],
.stApp [data-testid="stPyplotChart"], .stApp [data-testid="stDeckGlJsonChart"] { display: none !important; }
.energy-art, .energy-under, .energy-orb { display: none; }
"""


def contrast_css(mode):
    if mode == "Light":
        v = "--panel: #FFFFFF; --well: #FFFFFF; --line: #17110F; --ink: #000000; --ink2: #17110F;"
    else:
        v = "--panel: #000000F2; --well: #000000; --line: #FFFFFFCC; --ink: #FFFFFF; --ink2: #FFFFFF;"
    return (f":root {{ {v} }}\n.energy-art, .energy-under {{ opacity: .12; }}\n"
            ".stApp [data-testid='stMetric'], .stApp [data-testid='stAlert'], .stApp div[class*='st-key-card'] { border-width: 2px; }\n")


# Adds a speaker button to every number box, message and card, again after each page change (Streamlit redraws
# the page). The button reads that box aloud; a second press stops it.
READ_JS = """
<script>
(function () {
  window.__aecLang = "%LANG%";
  if (window.__aecRead) { window.__aecRead(); return; }
  var SEL = '[data-testid="stMetric"], [data-testid="stAlert"], div[class*="st-key-card"], [data-testid="stChatMessage"]';
  function voiceFor(lang) {
    var vs = speechSynthesis.getVoices(), p = lang.slice(0, 2);
    return vs.find(function (v) { return v.lang === lang; }) || vs.find(function (v) { return v.lang.slice(0, 2) === p; }) || null;
  }
  function say(btn, host) {
    var wasOn = btn.classList.contains("on");
    speechSynthesis.cancel();
    document.querySelectorAll(".aec-say.on").forEach(function (b) { b.classList.remove("on"); });
    if (wasOn) return;
    var copy = host.cloneNode(true);
    copy.querySelectorAll(".aec-say, [data-testid='stTooltipIcon'], svg").forEach(function (n) { n.remove(); });
    var text = (copy.innerText || copy.textContent || "").replace(/\\s+/g, " ").trim();
    if (!text) return;
    var u = new SpeechSynthesisUtterance(text), lang = window.__aecLang === "ar" ? "ar-EG" : "en-US";
    u.lang = lang;
    var v = voiceFor(lang); if (v) u.voice = v;
    u.onend = u.onerror = function () { btn.classList.remove("on"); };
    btn.classList.add("on");
    speechSynthesis.speak(u);
  }
  function add() {
    var label = window.__aecLang === "ar" ? "%LABEL_AR%" : "Read aloud";
    document.querySelectorAll(SEL).forEach(function (host) {
      var old = host.querySelector(":scope > .aec-say");
      if (old) { old.setAttribute("aria-label", label); old.title = label; return; }
      var b = document.createElement("button");
      b.type = "button"; b.className = "aec-say"; b.textContent = "\\uD83D\\uDD0A";
      b.setAttribute("aria-label", label);
      b.title = label;
      b.addEventListener("click", function (e) { e.preventDefault(); e.stopPropagation(); say(b, host); });
      host.classList.add("aec-host");
      host.appendChild(b);
    });
  }
  window.__aecRead = add;  // a later run (other language) only refreshes the buttons
  add();
  new MutationObserver(function () { clearTimeout(window.__aecT); window.__aecT = setTimeout(add, 300); })
    .observe(document.body, { childList: true, subtree: true });
})();
</script>
"""


def chosen():
    return [o for o in st.session_state.get("a11y", []) if o in OPTIONS]


def page_css(options, mode):
    css = BASE_CSS
    if "read" in options:
        css += READ_CSS
    if "big" in options:
        css += BIG_CSS
    if "contrast" in options:
        css += contrast_css(mode)
    if "simple" in options:
        css += SIMPLE_CSS
    return css


def read_js(lang):
    return READ_JS.replace("%LANG%", "ar" if lang == "ar" else "en").replace("%LABEL_AR%", AR["Read aloud"])


def apply(mode="Dark"):
    """Puts the chosen options on the page. Call once per page, after theme.apply()."""
    options = chosen()
    st.html(f"<style>{page_css(options, mode)}</style>")
    if "read" in options:
        st.html(read_js("ar" if is_ar() else "en"), unsafe_allow_javascript=True)


# Meter assistant: every answer gets a speaker button, even when "Read text aloud" is off
CHAT_CSS = ('[data-testid="stChatMessage"]:has([data-testid="stChatMessageAvatarAssistant"]) > .aec-say '
            "{ display: inline-flex; }\n"
            '[data-testid="stChatMessage"]:has([data-testid="stChatMessageAvatarAssistant"]) { padding-inline-end: 46px; }\n')

# After a question asked by voice: read the newest answer aloud by itself (the user has just used the page, so the
# browser lets it speak). The number makes Streamlit run it once for each new answer.
SPEAK_LAST_JS = """
<script>
setTimeout(function () {  // %N%
  var b = Array.from(document.querySelectorAll('[data-testid="stChatMessage"] > .aec-say')).pop();
  if (b && !b.classList.contains("on")) b.click();
}, 900);
</script>
"""


def chat_voice(speak_last=None):
    """Speaker buttons on the assistant's answers; speak_last (a number) also reads the newest answer aloud."""
    st.html(f"<style>{CHAT_CSS}</style>")
    st.html(read_js("ar" if is_ar() else "en"), unsafe_allow_javascript=True)
    if speak_last is not None:
        st.html(SPEAK_LAST_JS.replace("%N%", str(speak_last)), unsafe_allow_javascript=True)


def _pills(key, on_change=None):
    return st.pills(T("Ease of use"), OPTIONS, selection_mode="multi", key=key, label_visibility="collapsed",
                    format_func=lambda o: f"{ICONS[o]} {T(LABELS[o])}", on_change=on_change,
                    args=(key,) if on_change else None)


def _save_from(key):
    st.session_state.a11y = list(st.session_state.get(key) or [])
    st.session_state.a11y_asked = True


def question():
    """The once-per-visit question on Home. Shows nothing after Save or Skip."""
    if st.session_state.get("a11y_asked"):
        return
    with st.container(key="card_a11y_question"):
        st.subheader(T("How would you like to use AmperEC?"))
        st.caption(T("Pick any. You can change this later with the accessibility button at the top."))
        _pills("a11y_first")
        save, skip, _ = st.columns([1, 1, 3])
        save.button(T("Save"), type="primary", width="stretch", on_click=_save_from, args=("a11y_first",))
        skip.button(T("Skip"), width="stretch", on_click=lambda: st.session_state.update(a11y=[], a11y_asked=True))


def settings_button():
    """The accessibility button in the top row: change the choice at any time."""
    st.session_state["a11y_edit"] = chosen()  # shows the current choice (also one just saved on Home)
    with st.popover("", icon=":material/accessibility_new:", help=T("Accessibility")):
        st.markdown(f"**{T('Accessibility')}**")
        _pills("a11y_edit", on_change=_save_from)
