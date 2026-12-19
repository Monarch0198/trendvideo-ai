FROM postgres:17.12-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends python3 util-linux \
    && rm -rf /var/lib/apt/lists/* && command -v flock
COPY --chmod=0444 check.py probe.py /opt/diagnostic/
USER postgres
STOPSIGNAL SIGTERM
ENTRYPOINT ["/usr/bin/python3", "-I", "-B", "/opt/diagnostic/check.py"]
CMD []
