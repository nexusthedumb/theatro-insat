# THEATRO INSAT — réservation de places

| Page | Pour qui | Rôle |
|---|---|---|
| `index.html` | spectateurs | plan de salle, choix des places, récapitulatif, formulaire |
| `paiement.html` | spectateurs | transfert D17, envoi du reçu, suivi de la réservation |
| `admin.html` | équipe (code) | valider / refuser les réservations, gérer les numéros D17 |
| `gestion.html` | équipe (code) | bloquer / libérer des places, ajouter une représentation |

```
js/venue.js      À MODIFIER : prix unique (SEAT_PRICE), spectacles et dates (DEFAULT_EVENTS), lieu (VENUE_INFO)
js/plan.js       moteur du plan (index + gestion)     pov3d.js   vue 3D depuis une place
js/booking.js    sélection et formulaire              js/paiement.js, js/admin.js
api/state.js     places prises                        api/booking.js   réservation et reçu
api/admin.js     espace admin                         api/_lib/        base, règles, e-mail
```

## Mise en service

1. Vercel → Storage → **Upstash for Redis** relié au projet (déjà fait).
2. Vercel → Settings → **Environment Variables** :

| Variable | Obligatoire | Valeur |
|---|---|---|
| `THEATRO_ADMIN_PIN` | oui | code de l'espace admin : long et difficile à deviner |
| `BREVO_API_KEY` | oui | clé API de brevo.com |
| `MAIL_FROM` | oui | adresse d'expéditeur, vérifiée dans Brevo → Senders |
| `MAIL_FROM_NAME`, `MAIL_REPLY_TO` | non | nom affiché, adresse de réponse |

   (`RESEND_API_KEY` peut remplacer `BREVO_API_KEY`.)
   Pour une version de test : `THEATRO_NS=theatro-test` sépare ses données de celles du vrai site. Ne pas la définir en production.
3. Vérifier dates et prix dans `js/venue.js`, puis redéployer : `vercel --prod`.
4. Ouvrir `/admin.html`, entrer le code, ajouter les numéros D17.

## Règles

- **Places** : gardées 20 minutes pendant le paiement, puis bloquées dès l'envoi du reçu
  (« En attente de validation »). Deux personnes ne peuvent pas prendre la même place.
- **Prix** : le même pour toutes les places (`SEAT_PRICE`), recalculé par le serveur ; 10 places maximum par réservation.
- **Numéros D17** : un numéro n'est affiché que s'il est actif et s'il lui reste assez pour le montant
  à payer. Plafond 500 DT par jour (`DAILY_LIMIT` dans `api/_lib/core.js`).
- **Le montant est compté à l'envoi du reçu.** Le site ne lit pas les comptes D17 : un transfert reçu en dehors
  du site n'est pas compté, et deux spectateurs qui paient au même moment peuvent dépasser le plafond.
  Dans ce cas la réservation porte un avertissement dans l'admin.
- **Minuit (heure de Tunis)** : les compteurs repartent à 0. Un numéro désactivé à la main le reste.
- **Refus** : places remises en vente, montant retiré du compteur du jour du paiement.
- **« Rendre toutes les places disponibles »** (admin) : pour une représentation ou toutes. Les réservations
  concernées, même confirmées, passent à « Annulée » sans e-mail ; les totaux D17 du jour ne changent pas.
- **Numéro supprimé** : son historique reste consultable en bas de la liste.
- Si l'e-mail ne part pas, la réservation reste confirmée et l'admin propose « Renvoyer l'e-mail ».
- Les reçus sont conservés 180 jours.
