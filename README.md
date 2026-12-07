# offroad-nav · ניווט שטח

אפליקציית ניווט שטח אישית (PWA) שעובדת על GPS, עם מפות אופליין, הקלטת מסלולים, ניווט לנקודה, ייבוא/ייצוא GPX/KML וסנכרון נקודות ומסלולים בין מכשירים.

**הריפו מכיל קוד בלבד.** תוכן מסלולים מודרכים ממנויים בתשלום נשמר רק במכשיר (ייבוא קובץ) או בספרייה פרטית ברשת הביתית, ולעולם לא נכנס לכאן (ראו `.gitignore`).

## מקורות מידע פתוחים
| שכבה | מקור | רישיון |
|---|---|---|
| מפת טיולים ישראל | Israel Hiking Map | CC BY-NC-SA 3.0, © OpenStreetMap contributors |
| מסלולי טיול, מסלולים משותפים ונקודות עניין | Israel Hiking Map / Mapeak (אריחים וקטוריים `global_points`, API שיתוף וחיפוש) | CC BY-NC-SA 3.0, ODbL, ויקיפדיה CC BY-SA |
| OpenTopoMap | opentopomap.org | CC BY-SA, © OSM contributors, SRTM |
| תצלום אוויר / טופו עולמי | Esri World Imagery / World Topo | Esri terms, attribution required |
| CyclOSM, OSM | openstreetmap.org | ODbL |
| שבילים מסומנים | Waymarked Trails | CC BY-SA |
| גבהים (הצללה ותלת־ממד) | AWS Terrain Tiles (Terrarium) | Mapzen / various open DEMs |
| נקודות עניין (מעיינות, תצפיות, מערות…) | OpenStreetMap via Overpass API | ODbL |
| ערכים קרובים | Wikipedia geosearch | CC BY-SA |
| מזג אוויר | Open-Meteo | CC BY 4.0 |

ספריות: MapLibre GL JS (BSD-3), @tmcw/togeojson (BSD-2), Firebase JS SDK.

## הרצה מקומית
```
python3 -m http.server 8080
```
ואז http://localhost:8080 .

## סנכרון
פרויקט Firebase: `offroad-nav-879a0` (התחברות Google, Firestore עם `firestore.rules`). ההגדרות ב-`js/firebaseConfig.js` הן מזהים ציבוריים, לא סודות.



## ספריית מסלולים פרטית
קבצי מסלול (JSON) נמצאים בתיקייה `offroad-nav-routes` בגוגל דרייב של הבעלים, והאפליקציה קוראת אותם בהרשאת קריאה בלבד אחרי התחברות. קובץ `routes.json` אופציונלי באותה תיקייה מוסיף פרטים לחיפוש (אזור, אורך, קושי, מיקום). מסלול שהורד נשמר במכשיר יחד עם המפות סביבו, ועובד בלי קליטה.

## מסלולי נקב
שכבת "מסלולי נקב" (סימון "נ" בצבע רמת הקושי) עם סינון כמו באפליקציות טיולים: קושי, אורך, משך, אזור, עונה ומאפיינים. לחיצה על מסלול מציגה את הקו, החלופות, נקודות העניין, התיאור והנתונים.
**המידע לא נמצא במאגר הזה.** תוסף בבית (`oritre/home-addons`, תיקייה `nakeb_sync`) שומר עותק פרטי מאתר נקב ומגיש אותו עם מפתח פרטי. האפליקציה מקבלת את הכתובת והמפתח מקישור חיבור (`#nakeb=…`) ושומרת אותם במכשיר ובחשבון. בכל פתיחה האפליקציה שואלת את התוסף אם יש מסלולים חדשים, ושומרת במכשיר את הרשימה ואת המסלולים שנפתחו.

## Israel Hiking Map (Mapeak)
שכבות "מסלולי טיול" ו"נקודות עניין" בלשונית מידע מציגות את מה שמופיע באפליקציה של Israel Hiking Map (היום Mapeak): שבילים מסומנים, מסלולים שמשתמשים שיתפו בפומבי, ונקודות עניין עם תיאור ותמונה. המידע נטען כמו במפה שלהם, מהאריחים הווקטוריים הציבוריים `https://mapeak.com/vector/data/global_points/{z}/{x}/{y}.mvt` (זום 10–14) לפי האזור שעל המסך. לחיצה על מסלול טוענת את הקו המלא (מסלול משותף: `/api/urls/<id>`; שביל מסומן: Overpass) ושומרת אותו במכשיר. רישיון: אריחים © Mapeak CC BY-NC-SA 3.0, נתונים © OpenStreetMap ODbL (ראו mapeak.com/attribution). שימוש אישי לא מסחרי, עם ייחוס, בלי הורדה גורפת.

## כל ארץ ישראל בלי קליטה
ב"עוד" > "כל ארץ ישראל בלי קליטה" מורידים בלחיצה את כל הארץ (כולל יהודה ושומרון, הגולן ועזה), עם הגודל לפני ההורדה:
| שכבה | מקור | גודל בערך |
|---|---|---|
| OpenStreetMap לא מקוונת (מפה וקטורית, עד זום 15, שמות בעברית) | Protomaps basemap (ODbL), חתוך לגבולות הארץ | 150 MB |
| שבילים מסומנים בצבעי הסימון | OSM route relations (ODbL) | 5 MB |
| גבהים להצללה ותלת־ממד, עד זום 12 | AWS Terrain Tiles (S3, open data) | 30 MB |

הקבצים נבנים אוטומטית ב-GitHub Actions (`.github/workflows/offline-maps.yml`, `tools/offline/`) פעם בחודש, ונדחפים לענף `offline-maps` בלי היסטוריה. האפליקציה מורידה אותם מ-raw.githubusercontent.com לאחסון של הדפדפן (Cache Storage) ומבקשת אחסון קבוע.
מפות שהשרתים שלהן אוסרים הורדה גורפת (OSM הרגילה, Israel Hiking Map, OpenTopoMap, CyclOSM, Esri, Waymarked Trails) נשארות עם הורדה לפי אזור, והסיבה מוצגת באפליקציה.
