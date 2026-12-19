FROM postgres:17.12-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-cryptography util-linux \
    && rm -rf /var/lib/apt/lists/* && command -v flock && command -v pg_checksums
COPY --chmod=0444 check.py probe.py lab.py schema.json /opt/diagnostic/
USER postgres
STOPSIGNAL SIGTERM
ENTRYPOINT ["/usr/bin/python3", "-I", "-B", "/opt/diagnostic/check.py"]
CMD []
