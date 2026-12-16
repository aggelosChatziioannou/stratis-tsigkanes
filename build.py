# Φτιάχνει τον φάκελο public/ που ανεβαίνει στο Firebase: μόνο η επίσημη σελίδα (εκδοχή Ζ) ως index.html και η διαχείριση.
# Τρέχει αυτόματα πριν από κάθε "firebase deploy" (δες firebase.json, predeploy).
import shutil, os
here = os.path.dirname(os.path.abspath(__file__))
out = os.path.join(here, "public")
shutil.rmtree(out, ignore_errors=True)
os.makedirs(os.path.join(out, "vendor"))
copy = {"index.html": "index.html", "diaxeirisi.html": "diaxeirisi.html", "content.js": "content.js",
        "store.js": "store.js", "base.css": "base.css", "vendor/vue.global.prod.js": "vendor/vue.global.prod.js"}
for src, dst in copy.items():
    shutil.copyfile(os.path.join(here, src), os.path.join(out, dst))
shutil.copytree(os.path.join(here, "images"), os.path.join(out, "images"), ignore=shutil.ignore_patterns("*.svg"))
print("public/ ready:", sorted(os.listdir(out)))
