from reportlab.lib.pagesizes import A4
from reportlab.pdfgen import canvas
from reportlab.lib.colors import HexColor, white
from reportlab.platypus import Paragraph
from reportlab.lib.styles import ParagraphStyle

BROWN = HexColor("#462E09"); GOLD = HexColor("#C8A96E"); BEIGE = HexColor("#F8F4F0")
TEXT = HexColor("#5a4a3a"); BORDER = HexColor("#E0D8D0"); SLATE = HexColor("#8B8B9B")
WINE = HexColor("#5B1A22"); CREAM = HexColor("#F7EFE7")
W, H = A4; L, R, T, B = 55, 55, 45, 58; CW = W - L - R
DATE = "02.12.2026"; KAMP = "Mavi-Block in M014"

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
c = canvas.Canvas("Briefing_Mavi-Block-M014_25-12-26.pdf", pagesize=A4)
y = header(c, "Email-Briefing", "Mavi-Warteliste – Zusatzblock in der M014")
y = section(c, y, "01", "Kampagnen-Info")
for lab, t in [
    ("KAMPAGNENNAME", "Zusätzliche Grafik für die Mail <b>M014-MX-SAL-XMS-261225</b> („Jetzt bist du dran“). Alles andere zur M014 steht wie gewohnt im Briefing im Creative Hub."),
    ("KAMPAGNENTYP", "Warteliste-Erinnerung – ein zusätzlicher Banner innerhalb der Weihnachts-Mail"),
    ("ZIEL", "Leser auf die Mavi-Warteliste bringen (Eintrag auf der Produktseite)"),
    ("PSYCHOLOGISCHER HEBEL", "Exklusivität + Verlustangst: Wer auf der Warteliste ist, erfährt den Vorverkauf zuerst – und nur im Vorverkauf ist der Versand gratis"),
    ("ZIELGRUPPE", "Wie M014 (Newsletter-Empfänger) – keine eigene Segmentierung"),
    ("VERSANDDATUM", "Fr 25.12.2026, 10:00 (mit der M014) · Grafik fertig bis Do 24.12."),
    ("ABSENDER", "7 o'clock living"),
    ("MECHANIK", "1 Banner, 1200 px breit, im Look der übrigen M014-Grafiken. <b>Position:</b> nach dem Hauptteil („selbst beschenken“), vor der Closing-Grafik. Klick führt auf die Mavi-Produktseite mit Wartelistenformular. <b>Kein Preis</b> auf der Grafik (Newlaunch-Regel)."),
]:
    y = field(c, y, lab, t)
divider(c, y - 4)
y = section(c, y - 4, "02", "Zielwirkung")
y = para(c, "Wer Geschenkgeld hat, findet sofort einen Grund: <i>„Übermorgen geht's los – ich trag mich jetzt ein, bin zuerst dran und spare den Versand.“</i>", body, L, y - 6, CW)
footer(c, "Email-Briefing", 1); c.showPage()

y = H - T
c.setFont("Helvetica-Bold", 8.5); c.setFillColor(GOLD); c.drawString(L, y - 10, "KERNAUSSAGE")
box_top = y - 22
txt = ("In zwei Tagen startet der Vorverkauf – letzte Chance, sich einzutragen. Der Banner löst genau eine Handlung aus: auf die Warteliste.<br/><br/>"
       "<b>„In 2 Tagen: Mavi Travelbecher. Trag dich jetzt ein – die Warteliste kommt zuerst rein, und im Vorverkauf zahlst du keinen Versand.“</b><br/><br/>"
       "Timing: Die Warteliste bekommt den Vorverkauf am 26.12. per Mail, alle anderen am 27.12. Wer sich am 25. einträgt, ist noch dabei. "
       "Geliefert wird ab Mitte Januar.")
p = Paragraph(txt, body); _, ph = p.wrap(CW - 32, 1000)
c.setFillColor(BEIGE); c.rect(L, box_top - ph - 32, CW, ph + 32, fill=1, stroke=0)
p.drawOn(c, L + 16, box_top - 16 - ph)
y = box_top - ph - 52
c.setFont("Helvetica-Bold", 8.5); c.setFillColor(GOLD); c.drawString(L, y - 10, "TEXTE AUF DER GRAFIK")
y = para(c, "Zeile oben (klein, Großbuchstaben): <b>IN 2 TAGEN</b><br/>Titel: <b>Mavi Travelbecher</b><br/>Text: <b>Trag dich jetzt ein – die Warteliste kommt zuerst rein, und im Vorverkauf zahlst du keinen Versand.</b><br/>Button: <b>AUF DIE WARTELISTE</b>", val, L, y - 16, CW) - 14
c.setFont("Helvetica-Bold", 8.5); c.setFillColor(GOLD); c.drawString(L, y - 10, "BILDMATERIAL")
y = para(c, "Mavi-Shooting (in Shopify an den Mavi-Produkten), gern das Bild mit allen drei Farben nebeneinander.", val, L, y - 16, CW) - 14
c.setFont("Helvetica-Bold", 8.5); c.setFillColor(GOLD); c.drawString(L, y - 10, "ABGABE")
y = para(c, "Zusammen mit den übrigen M014-Grafiken in 03_Export ablegen. Verlinkung: https://7oclock.de/products/kaffeebecher-to-go-mit-deckel-beige-mavi", val, L, y - 16, CW)
footer(c, "Email-Briefing", 2); c.save()

