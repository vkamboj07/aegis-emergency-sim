"""Run the service: `python -m aegis.api`.

A convenience wrapper so the app starts the same way in development and in a
container, without anyone having to remember the uvicorn incantation. PORT is
read from the environment because that is how every host assigns one.

Always one worker process: sessions live in memory (see sessions.py), so a
second worker would not know the first one's runs. Scale up, not out.
"""
import logging
import os

from aegis.api import settings


def main():
    import uvicorn
    logging.basicConfig(level=settings.LOG_LEVEL.upper(),
                        format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    uvicorn.run(
        "aegis.api.app:app",
        host=os.environ.get("AEGIS_HOST", "0.0.0.0"),
        port=int(os.environ.get("PORT", "8000")),
        workers=1,
        reload=os.environ.get("AEGIS_RELOAD", "").lower() in ("1", "true", "yes"),
        log_level=settings.LOG_LEVEL,
        access_log=False,               # the app logs requests itself, minus the state polls
        server_header=False,
        # Trust X-Forwarded-* only from these addresses. Behind a platform proxy
        # (Render, Fly, Cloud Run, ...) set AEGIS_FORWARDED_ALLOW_IPS="*".
        proxy_headers=True,
        forwarded_allow_ips=os.environ.get("AEGIS_FORWARDED_ALLOW_IPS", "127.0.0.1"),
        timeout_graceful_shutdown=10,
    )


if __name__ == "__main__":
    main()
