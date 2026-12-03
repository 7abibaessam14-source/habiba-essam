"""
test_accessibility_local.py - checks accessibility.py without a browser: the CSS for each option, the read-aloud
script and the Home question (with Streamlit's AppTest).
Run: py test_accessibility_local.py
"""

from streamlit.testing.v1 import AppTest

import accessibility as a

ok = True


def check(name, cond):
    global ok
    ok &= bool(cond)
    print(f"{'ok  ' if cond else 'FAIL'} {name}")


# ---- CSS for each option
none = a.page_css([], "Dark")
check("nothing chosen: speaker buttons stay hidden", ".aec-say { display: none" in none and "display: inline-flex" not in none)
check("nothing chosen: text size and charts unchanged", "font-size: 120%" not in none and "stVegaLiteChart" not in none)
check("read aloud shows the speaker buttons", ".aec-say { display: inline-flex" in a.page_css(["read"], "Dark"))
check("bigger text makes the text bigger", "html { font-size: 120%; }" in a.page_css(["big"], "Dark"))
check("simple view hides the charts", "stVegaLiteChart" in a.page_css(["simple"], "Dark"))
check("simple view hides the moving background", ".energy-art, .energy-under, .energy-orb { display: none; }" in a.page_css(["simple"], "Dark"))
check("stronger colors in dark: white text", "--ink: #FFFFFF" in a.page_css(["contrast"], "Dark"))
check("stronger colors in light: black text", "--ink: #000000" in a.page_css(["contrast"], "Light"))
allc = a.page_css(a.OPTIONS, "Dark")
check("all options together", all(s in allc for s in ("inline-flex", "120%", "stVegaLiteChart", "--ink: #FFFFFF")))

# ---- read-aloud script
en, ar = a.read_js("en"), a.read_js("ar")
check("script speaks English on the English site", 'window.__aecLang = "en"' in en)
check("script speaks Arabic on the Arabic site", 'window.__aecLang = "ar"' in ar and "ar-EG" in ar)
check("script has no placeholders left", "%LANG%" not in en and "%LABEL_AR%" not in ar)
check("script uses the free browser voice (no key, no server)", "speechSynthesis" in en and "fetch(" not in en)
check("script is added only once per page", "if (window.__aecRead) { window.__aecRead(); return; }" in en)
check("never asks about a disability", "disab" not in (a.__doc__.split("It never")[0] + "".join(a.LABELS.values())).lower())
check("every option has an Arabic label", all(a.LABELS[o] in a.AR for o in a.OPTIONS))
check("chat answers get speaker buttons (assistant only)", "stChatMessageAvatarAssistant" in a.CHAT_CSS and "stChatMessage" in en)
check("speak-last script reads the newest answer", "%N%" not in a.SPEAK_LAST_JS.replace("%N%", "3") and ".pop()" in a.SPEAK_LAST_JS)
check("voice messages have Arabic", "Ask by voice" in a.AR and "Listening to your question..." in a.AR)

# ---- the Home question (AppTest runs a tiny page that uses the module like app.py does)
PAGE = """
import streamlit as st
import accessibility
accessibility.apply("Dark")
accessibility.settings_button()
accessibility.question()
"""
at = AppTest.from_string(PAGE).run()
check("the question shows on the first visit", any("How would you like" in s.value for s in at.subheader))
at.session_state["a11y_first"] = ["read", "big"]
at.button[0].click().run()  # Save
check("Save keeps the choice", at.session_state["a11y"] == ["read", "big"])
check("after Save the question is gone", not any("How would you like" in s.value for s in at.subheader))
check("the top button shows the saved choice", at.session_state["a11y_edit"] == ["read", "big"])

at2 = AppTest.from_string(PAGE).run()
at2.button[1].click().run()  # Skip
check("Skip: nothing chosen and the question is gone", at2.session_state["a11y"] == [] and not at2.subheader)
check("no errors on the page", not at.exception and not at2.exception)

print("\nRESULT:", "PASS" if ok else "FAIL")
raise SystemExit(0 if ok else 1)
