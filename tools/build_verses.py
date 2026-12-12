import json, re, sys, os
SRC = sys.argv[1]; OUT = sys.argv[2]
# (id, book file, display book, ref, themes)
V = [
 ("phil4_6","philippians","Philippians","4:6-7","anxiety worry peace prayer"),
 ("mt6_34","matthew","Matthew","6:34","anxiety worry future"),
 ("1pet5_7","1peter","1 Peter","5:7","anxiety worry care burden"),
 ("jn14_27","john","John","14:27","peace fear anxiety"),
 ("isa26_3","isaiah","Isaiah","26:3","peace trust mind"),
 ("ps4_8","psalms","Psalm","4:8","sleep evening rest peace safety"),
 ("mt11_28","matthew","Matthew","11:28-29","rest weary burden tired"),
 ("ps23_1","psalms","Psalm","23:1-3","rest guidance provision peace"),
 ("ps23_4","psalms","Psalm","23:4","fear grief protection darkness"),
 ("isa41_10","isaiah","Isaiah","41:10","fear strength courage help"),
 ("josh1_9","joshua","Joshua","1:9","courage strength fear new beginnings"),
 ("phil4_13","philippians","Philippians","4:13","strength perseverance work"),
 ("isa40_31","isaiah","Isaiah","40:31","strength weary perseverance hope"),
 ("2cor12_9","2corinthians","2 Corinthians","12:9","weakness strength grace struggle"),
 ("ps46_1","psalms","Psalm","46:1","strength refuge trouble protection"),
 ("ps121_1","psalms","Psalm","121:1-2","help strength protection"),
 ("ps91_1","psalms","Psalm","91:1-2","protection safety refuge"),
 ("ps121_7","psalms","Psalm","121:7-8","protection safety travel family"),
 ("prov3_5","proverbs","Proverbs","3:5-6","guidance decision trust wisdom direction"),
 ("jas1_5","james","James","1:5","wisdom guidance decision"),
 ("ps32_8","psalms","Psalm","32:8","guidance direction decision"),
 ("ps119_105","psalms","Psalm","119:105","guidance direction scripture"),
 ("jer29_11","jeremiah","Jeremiah","29:11","hope future plans guidance"),
 ("rom8_28","romans","Romans","8:28","hope trust hardship purpose"),
 ("ps34_18","psalms","Psalm","34:18","grief loss brokenhearted sorrow"),
 ("mt5_4","matthew","Matthew","5:4","grief mourning comfort loss"),
 ("rev21_4","revelation","Revelation","21:4","grief death loss hope heaven"),
 ("jn11_25","john","John","11:25-26","grief death eternal life hope"),
 ("ps147_3","psalms","Psalm","147:3","healing brokenhearted grief"),
 ("2cor1_3","2corinthians","2 Corinthians","1:3-4","comfort grief suffering"),
 ("jer17_14","jeremiah","Jeremiah","17:14","healing health sickness"),
 ("jas5_15","james","James","5:15","healing sickness prayer forgiveness"),
 ("ps103_2","psalms","Psalm","103:2-3","healing forgiveness gratitude"),
 ("isa53_5","isaiah","Isaiah","53:5","healing redemption"),
 ("3jn1_2","3john","3 John","1:2","health healing wellbeing"),
 ("1jn1_9","1john","1 John","1:9","forgiveness sin confession"),
 ("eph4_32","ephesians","Ephesians","4:32","forgiveness kindness relationships"),
 ("col3_13","colossians","Colossians","3:13","forgiveness forgiving others relationships"),
 ("ps103_12","psalms","Psalm","103:12","forgiveness sin grace"),
 ("mt6_14","matthew","Matthew","6:14","forgiveness forgiving others"),
 ("ps51_10","psalms","Psalm","51:10","forgiveness repentance renewal"),
 ("1th5_16","1thessalonians","1 Thessalonians","5:16-18","gratitude thanksgiving joy prayer"),
 ("ps100_4","psalms","Psalm","100:4-5","gratitude praise thanksgiving"),
 ("ps107_1","psalms","Psalm","107:1","gratitude thanksgiving goodness"),
 ("jas1_17","james","James","1:17","gratitude blessings gifts"),
 ("ps118_24","psalms","Psalm","118:24","morning joy gratitude new day"),
 ("lam3_22","lamentations","Lamentations","3:22-23","morning mercy faithfulness new day hope"),
 ("ps5_3","psalms","Psalm","5:3","morning prayer"),
 ("ps143_8","psalms","Psalm","143:8","morning guidance trust"),
 ("ps63_6","psalms","Psalm","63:6-7","evening night reflection"),
 ("ps141_2","psalms","Psalm","141:2","evening prayer"),
 ("josh24_15","joshua","Joshua","24:15","family household faith"),
 ("num6_24","numbers","Numbers","6:24-26","blessing family protection peace"),
 ("ps127_3","psalms","Psalm","127:3","children family parenting"),
 ("prov22_6","proverbs","Proverbs","22:6","children parenting family"),
 ("1cor13_4","1corinthians","1 Corinthians","13:4-7","love marriage relationships family"),
 ("col3_14","colossians","Colossians","3:14","love relationships marriage unity"),
 ("heb11_1","hebrews","Hebrews","11:1","faith trust doubt"),
 ("mk9_24","mark","Mark","9:24","faith doubt belief"),
 ("heb11_6","hebrews","Hebrews","11:6","faith seeking god"),
 ("rom10_17","romans","Romans","10:17","faith scripture"),
 ("rom15_13","romans","Romans","15:13","hope joy peace faith"),
 ("ps42_11","psalms","Psalm","42:11","hope depression sadness discouragement"),
 ("rom12_12","romans","Romans","12:12","hope patience prayer perseverance"),
 ("gal6_9","galatians","Galatians","6:9","perseverance work weary"),
 ("col3_23","colossians","Colossians","3:23-24","work job career"),
 ("ps90_17","psalms","Psalm","90:17","work job success"),
 ("mt6_33","matthew","Matthew","6:33","provision priorities finances needs"),
 ("phil4_19","philippians","Philippians","4:19","provision finances needs money"),
 ("deut31_8","deuteronomy","Deuteronomy","31:8","fear loneliness new beginnings presence"),
 ("heb13_5","hebrews","Hebrews","13:5","loneliness contentment presence"),
 ("ps139_9","psalms","Psalm","139:9-10","loneliness presence guidance travel"),
 ("isa43_2","isaiah","Isaiah","43:2","trials hardship protection"),
 ("rom8_38","romans","Romans","8:38-39","love of god assurance fear"),
 ("jn3_16","john","John","3:16","love of god salvation faith"),
 ("1jn4_18","1john","1 John","4:18","fear love"),
 ("mt7_7","matthew","Matthew","7:7","prayer asking seeking"),
 ("jer33_3","jeremiah","Jeremiah","33:3","prayer calling on god"),
 ("1jn5_14","1john","1 John","5:14","prayer confidence will of god"),
 ("ps55_22","psalms","Psalm","55:22","burden worry anxiety"),
 ("2tim1_7","2timothy","2 Timothy","1:7","fear courage confidence"),
 ("mic6_8","micah","Micah","6:8","justice humility guidance living"),
 ("eph6_10","ephesians","Ephesians","6:10-11","strength temptation spiritual battle"),
 ("1cor10_13","1corinthians","1 Corinthians","10:13","temptation addiction struggle"),
 ("ps37_4","psalms","Psalm","37:4-5","desires plans trust"),
 ("ps46_10","psalms","Psalm","46:10","stillness peace rest"),
 ("zep3_17","zephaniah","Zephaniah","3:17","love of god joy comfort"),
 ("2cor5_17","2corinthians","2 Corinthians","5:17","new beginnings renewal change"),
 ("isa43_18","isaiah","Isaiah","43:18-19","new beginnings change future"),
 ("ecc3_1","ecclesiastes","Ecclesiastes","3:1","seasons change timing"),
 ("ps30_5","psalms","Psalm","30:5","grief sorrow joy hope"),
 ("mt18_20","matthew","Matthew","18:20","community church gathering prayer"),
 ("heb10_24","hebrews","Hebrews","10:24-25","community church encouragement"),
 ("lk1_37","luke","Luke","1:37","impossible faith hope"),
 ("ps27_1","psalms","Psalm","27:1","fear courage light protection"),
]
def load(book):
    return json.load(open(os.path.join(SRC, book + ".json")))
cache = {}
out = []
for vid, book, disp, ref, themes in V:
    data = cache.setdefault(book, load(book))
    ch, vs = ref.split(":")
    ch = int(ch)
    if "-" in vs: a, b = map(int, vs.split("-"))
    else: a = b = int(vs)
    parts = []
    for v in range(a, b + 1):
        t = "".join(e.get("value", "") for e in data if e.get("chapterNumber") == ch and e.get("verseNumber") == v and "value" in e)
        if not t.strip(): print("MISSING", vid, v, file=sys.stderr); sys.exit(1)
        parts.append(t)
    text = re.sub(r"\s+", " ", " ".join(parts)).strip()
    # Use the familiar "the LORD" in place of "Yahweh" (as the WEB British/Messianic editions do)
    text = re.sub(r"(^|[.!?;:]\s+|[‘“]\s*)Yahweh", lambda m: m.group(1) + "The LORD", text)
    text = text.replace("Yahweh", "the LORD")
    # Tidy fragments: unmatched quote marks and a lowercase start
    if text.count("“") < text.count("”") and text.endswith("”"): text = text[:-1]
    if text.count("“") > text.count("”") and text.startswith("“"): text = text[1:]
    if text.startswith("‘") and text.endswith("’"): text = text[1:-1]
    if text.startswith("‘") and text.count("‘") > text.count("’"): text = text[1:]
    if text.endswith("’") and not text.endswith("s’") and text.count("’") > text.count("‘") + text.count("n’t") + text.count("’s") + text.count("’ll") + text.count("’re") + text.count("’m") + text.count("’ve") + text.count("’d"): text = text[:-1]
    text = text[:1].upper() + text[1:]
    if text[-1] in ",;:": text = text[:-1] + "…"
    out.append({"id": vid, "ref": f"{disp} {ref}", "text": text, "themes": themes})
open(OUT, "w").write("// World English Bible (public domain). Generated by tools/build_verses.py\nexport const VERSES = " + json.dumps(out, ensure_ascii=False, indent=1) + ";\n")
print(len(out), "verses")
