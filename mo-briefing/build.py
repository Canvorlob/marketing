from reportlab.lib.pagesizes import A4
from reportlab.pdfgen import canvas
from reportlab.lib.colors import HexColor, white
from reportlab.platypus import Paragraph
from reportlab.lib.styles import ParagraphStyle

BROWN = HexColor("#462E09"); GOLD = HexColor("#C8A96E"); BEIGE = HexColor("#F8F4F0")
TEXT = HexColor("#5a4a3a"); BORDER = HexColor("#E0D8D0"); SLATE = HexColor("#8B8B9B")
WINE = HexColor("#5B1A22"); CREAM = HexColor("#F7EFE7")
W, H = A4; L, R, T, B = 55, 55, 45, 58; CW = W - L - R
DATE = "02.12.2026"; KAMP = "Mavi-Block in M001"

body = ParagraphStyle("b", fontName="Helvetica", fontSize=10.5, leading=15, textColor=TEXT)
val = ParagraphStyle("v", fontName="Helvetica", fontSize=10.5, leading=14.5, textColor=BROWN)

def footer(c, kind, n):
    c.setStrokeColor(GOLD); c.setLineWidth(0.5); c.line(L, B - 18, W - R, B - 18)
    c.setFont("Helvetica", 8); c.setFillColor(GOLD)
    c.drawString(L, B - 30, f"7 o'clock living  |  {kind}  |  {DATE} {KAMP}")
    c.drawRightString(W - R, B - 30, f"Seite {n}")

def header(c, title, sub):
    y = H - T
    c.setFont("Helvetica-Bold", 10); c.setFillColor(GOLD); c.drawString(L, y - 10, "7 O'CLOCK LIVING")
    c.setFont("Helvetica-Bold", 36); c.setFillColor(BROWN); c.drawString(L, y - 52, title)
    c.setFont("Helvetica", 15); c.setFillColor(GOLD); c.drawString(L, y - 74, sub)
    divider(c, y - 90)
    return y - 90

def divider(c, y):
    c.setStrokeColor(GOLD); c.setLineWidth(1); c.line(L, y, W - R, y)

def para(c, text, style, x, y, w):
    p = Paragraph(text, style); _, h = p.wrap(w, 1000); p.drawOn(c, x, y - h); return y - h

def section(c, y, num, head):
    c.setFont("Helvetica-Bold", 9); c.setFillColor(GOLD); c.drawString(L, y - 22, f"SECTION {num}")
    c.setFont("Helvetica-Bold", 26); c.setFillColor(BROWN); c.drawString(L, y - 50, head)
    return y - 62

def field(c, y, label, text):
    c.setFont("Helvetica-Bold", 8.5); c.setFillColor(GOLD); c.drawString(L, y - 10, label)
    return para(c, text, val, L, y - 14, CW) - 9

def badge(c, x, y, text, color):
    c.setFont("Helvetica-Bold", 7); w = c.stringWidth(text, "Helvetica-Bold", 7) + 12
    c.setFillColor(color); c.roundRect(x - w, y - 7, w, 13, 6, fill=1, stroke=0)
    c.setFillColor(white); c.drawCentredString(x - w / 2, y - 3, text)

# ---------------- BRIEFING ----------------
c = canvas.Canvas("Briefing_Mavi-Block-M001_02-12-26.pdf", pagesize=A4)
y = header(c, "Email-Briefing", "Mavi-Warteliste – Zusatzblock in der M001")
y = section(c, y, "01", "Kampagnen-Info")
for lab, t in [
    ("KAMPAGNENNAME", "Neue Grafik für die bestehende Mail <b>M001-MX-SAL-XMS-261202-Christmas-Deal-Start</b> (Betreff: „Weihnachten zieht ein: bis zu 60 %“). Die übrigen Grafiken der M001 bleiben unverändert."),
    ("KAMPAGNENTYP", "Newlaunch-Teaser / Warteliste – ein zusätzlicher Banner innerhalb der Christmas-Mail"),
    ("ZIEL", "Leser auf die Mavi-Warteliste bringen (Eintrag auf der Produktseite)"),
    ("PSYCHOLOGISCHER HEBEL", "Exklusivität + Verlustangst: Wer auf der Warteliste ist, erfährt den Vorverkauf zuerst – und nur im Vorverkauf ist der Versand gratis"),
    ("ZIELGRUPPE", "Wie M001 (Newsletter-Empfänger) – keine eigene Segmentierung"),
    ("VERSANDDATUM", "Heute, Mi 02.12.2026 (mit der M001)"),
    ("ABSENDER", "7 o'clock living"),
    ("MECHANIK", "1 Banner, 1200 px breit, im Look der M001 (Weinrot #5B1A22 / Creme #F8F5F0). <b>Position:</b> zwischen der Box „Tipp von uns“ und der Bewertungs-Grafik (-06). Klick führt auf die Mavi-Produktseite mit Wartelistenformular. <b>Kein Preis</b> auf der Grafik (Newlaunch-Regel)."),
]:
    y = field(c, y, lab, t)
divider(c, y - 4)
y = section(c, y - 4, "02", "Zielwirkung")
y = para(c, "Der Leser stolpert mitten in der Weihnachts-Mail über etwas Neues und denkt: <i>„Den will ich – und wenn ich mich jetzt eintrage, spare ich den Versand.“</i>", body, L, y - 6, CW)
footer(c, "Email-Briefing", 1); c.showPage()

y = H - T
c.setFont("Helvetica-Bold", 8.5); c.setFillColor(GOLD); c.drawString(L, y - 10, "KERNAUSSAGE")
box_top = y - 22
txt = ("Mavi kommt – und wer früh dran ist, profitiert. Der Banner soll neugierig machen und genau eine Handlung auslösen: auf die Warteliste.<br/><br/>"
       "<b>„Mavi Travelbecher – bald da. Vorverkauf ab 27.12., wer vorbestellt, zahlt keinen Versand.“</b><br/><br/>"
       "Timing: Die Warteliste öffnet heute überall gleichzeitig (Shop, Story, Mail). Der Vorverkauf startet am 27.12., die Warteliste erfährt es zuerst. "
       "Geliefert wird ab Mitte Januar.")
p = Paragraph(txt, body); _, ph = p.wrap(CW - 32, 1000)
c.setFillColor(BEIGE); c.rect(L, box_top - ph - 32, CW, ph + 32, fill=1, stroke=0)
p.drawOn(c, L + 16, box_top - 16 - ph)
y = box_top - ph - 52
c.setFont("Helvetica-Bold", 8.5); c.setFillColor(GOLD); c.drawString(L, y - 10, "TEXTE AUF DER GRAFIK")
y = para(c, "Zeile oben (klein, Großbuchstaben): <b>BALD DA</b><br/>Titel: <b>Mavi Travelbecher</b><br/>Text: <b>Vorverkauf ab 27.12. – wer vorbestellt, zahlt keinen Versand.</b><br/>Button: <b>AUF DIE WARTELISTE</b>", val, L, y - 16, CW) - 14
c.setFont("Helvetica-Bold", 8.5); c.setFillColor(GOLD); c.drawString(L, y - 10, "BILDMATERIAL")
y = para(c, "Mavi aus dem Mavi-Shooting, gern alle drei Farben (Beige, Braun, Rosa) zusammen.", val, L, y - 16, CW) - 14
c.setFont("Helvetica-Bold", 8.5); c.setFillColor(GOLD); c.drawString(L, y - 10, "ABGABE")
y = para(c, "Grafik als JPG (1200 px breit) hochladen und in der Sevio-Aufgabe Bescheid geben. Einbau in Klaviyo und Verlinkung übernimmt Can.", val, L, y - 16, CW)
footer(c, "Email-Briefing", 2); c.save()

# ---------------- PREVIEW ----------------
c = canvas.Canvas("Preview_Mavi-Block-M001_02-12-26.pdf", pagesize=A4)
y = header(c, "Email-Preview", "M001 Christmas-Deal-Start | Mittwoch 02.12.2026")
c.setFont("Helvetica-Bold", 8.5); c.setFillColor(GOLD); c.drawString(L, y - 20, "BETREFF")
c.setFont("Helvetica-Bold", 13); c.setFillColor(BROWN); c.drawString(L, y - 36, "Weihnachten zieht ein: bis zu 60 %")
c.setFont("Helvetica-Bold", 8.5); c.setFillColor(GOLD); c.drawString(L, y - 56, "PREHEADER")
c.setFont("Helvetica", 11); c.setFillColor(TEXT); c.drawString(L, y - 71, "Unser Christmas Deal läuft bis 26.12. – ganz ohne Code.")
y -= 86

def card(c, y, h, title, desc, kind="done", btn=None):
    if kind == "new":
        c.setFillColor(CREAM); c.setStrokeColor(WINE); c.setLineWidth(2)
        c.setDash(5, 3); c.rect(L, y - h, CW, h, fill=1, stroke=1); c.setDash()
        badge(c, W - R - 8, y - 12, "NEU · GRAFIK-TEAM", WINE)
        tcol = WINE
    else:
        c.setFillColor(BEIGE); c.setStrokeColor(BORDER); c.setLineWidth(0.6)
        c.rect(L, y - h, CW, h, fill=1, stroke=1)
        badge(c, W - R - 8, y - 12, "STEHT SCHON", SLATE)
        tcol = BROWN
    c.setFont("Helvetica-Bold", 11 if kind == "new" else 9.5); c.setFillColor(tcol)
    c.drawCentredString(W / 2, y - (22 if kind == "new" else 17), title)
    st = ParagraphStyle("d", fontName="Helvetica", fontSize=9 if kind != "new" else 9.5, leading=13, textColor=TEXT, alignment=1)
    para(c, desc, st, L + 40, y - (30 if kind == "new" else 22), CW - 80)
    if btn:
        bw = c.stringWidth(btn, "Helvetica-Bold", 8.5) + 30
        c.setFillColor(WINE); c.roundRect(W / 2 - bw / 2, y - h + 12, bw, 20, 3, fill=1, stroke=0)
        c.setFillColor(white); c.setFont("Helvetica-Bold", 8.5); c.drawCentredString(W / 2, y - h + 18.5, btn)
    return y - h - 6

y = card(c, y, 34, "1 · Hero-Grafik (-01)", "Christmas Deals bis 26.12. – bis zu 60 %")
y = card(c, y, 34, "2 · Persönlicher Text", "„Hey …, danke für einen verrückten November …“")
y = card(c, y, 34, "3 · 2×2 Kategorie-Kacheln (-02 bis -05)", "Geschirr · Gläser · Kunstblumen · Vasen")
y = card(c, y, 34, "4 · Box „Tipp von uns“", "Lieber jetzt als im Dezember-Stress · Button „Zu den Deals“")
y = card(c, y, 118, "5 · NEU: Mavi-Banner (1200 px)",
         "<font color='#C8A96E'><b>BALD DA</b></font><br/><b>Mavi Travelbecher</b><br/>Vorverkauf ab 27.12. – wer vorbestellt, zahlt keinen Versand.<br/>"
         "<font size=8 color='#8a7a6a'>Bild: Mavi in Beige, Braun, Rosa (Shooting) · kein Preis · Look wie M001</font>",
         kind="new", btn="AUF DIE WARTELISTE")
footer(c, "Email-Preview", 1); c.showPage()
y = H - T
y = card(c, y, 34, "6 · Bewertungs-Grafik (-06)", "4,9 von 5 Sternen · Kundenstimmen")
y = card(c, y, 34, "7 · Closing-Grafik (-07)", "Bis 26.12. – ganz ohne Code")
y = card(c, y, 34, "8 · Footer", "Wie gewohnt – bleibt unverändert")
y -= 10
c.setFont("Helvetica-Bold", 8.5); c.setFillColor(GOLD); c.drawString(L, y - 10, "LINK DES MAVI-BANNERS")
c.setFont("Helvetica", 10); c.setFillColor(BROWN); c.drawString(L, y - 26, "https://7oclock.de/products/kaffeebecher-to-go-mit-deckel-beige-mavi")
footer(c, "Email-Preview", 2); c.save()
print("ok")
