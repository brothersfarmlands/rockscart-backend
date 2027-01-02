# One AWS server

Everything on one Ubuntu 24.04 EC2 server in Mumbai (`ap-south-1`): PostgreSQL 17, the API, the pictures, the website and the staff portals, with Caddy for HTTPS. Sign-in stays on Firebase.

1. **Server.** `t4g.small` (2 GB), 30 GB gp3 disk, an Elastic IP, and a security group open on 80 and 443 only. Use EC2 Instance Connect or Session Manager for the terminal.
2. **Install.** Clone this repo on the server and run `sudo BACKEND_REF=<branch> bash deploy/aws/setup.sh`.
3. **Old settings.** Run `sudo bash deploy/aws/old-settings.sh`, then paste Render's **Environment > Export > Copy env vars**. Nothing is shown on screen; it is saved as `/root/old.env` (mode 600). It holds the sign-in secrets, so nobody has to sign in again.
4. **Rehearse.** `sudo bash deploy/aws/import.sh` copies the database and pictures and compares every table's row count. The old hosting is only read, and pushes, alerts and timed jobs stay off on the copy. Check `https://<ip-with-dashes>.sslip.io/v1/health`.
   Then run `sudo bash deploy/aws/check.sh`, which compares the public answers with the live API and opens the pictures.
   `sudo node deploy/aws/try-order.js` signs in and places an unpaid order with a made-up customer; the next import clears it.
5. **Switch.** Suspend the Render service, run `sudo REPLACE=yes LIVE=yes bash deploy/aws/import.sh`, then in Hostinger point the root A record at the Elastic IP, and `api`, `admin`, `packer`, `rider` and `www` (CNAME) at `rockscart.com`. Lower the DNS TTL beforehand.
6. **Go back.** Before any new order on AWS: restore the old DNS records and resume Render. After that, orders exist only on AWS.
7. **Clean up.** Delete `/root/old.env`. Keep Supabase and Render for a while before deleting anything there.

Updates: `rockscart-update.timer` deploys new commits of the backend and website branches every 5 minutes, and puts the previous version back if the new one does not start. Log: `journalctl -u rockscart-update`. Branches: `/opt/rockscart/refs.env`.

Backups: `rockscart-backup.timer` saves the database each night to `/opt/rockscart/backups` (14 days). Those copies, and the pictures, are on the same disk, so also turn on daily EBS snapshots.

While `api.rockscart.com` still points to Render, picture links from the test address point there too and do not open.
