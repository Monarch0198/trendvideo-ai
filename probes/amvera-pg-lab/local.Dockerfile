# Local cgroup regression only. Never upload to Amvera.
FROM postgres:17.12-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-cryptography util-linux \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /test
COPY --chmod=0444 tests/amvera_pg_lab.py tests/
COPY --chmod=0444 probes/amvera-pg-lab/*.py probes/amvera-pg-lab/
COPY --chmod=0444 probes/amvera-storage/probe.py probes/amvera-storage/
COPY --chmod=0444 docs/amvera-pg17-lab.zip docs/
USER postgres
ENTRYPOINT ["/usr/bin/python3","-I","-B","tests/amvera_pg_lab.py","Integration"]
CMD []
