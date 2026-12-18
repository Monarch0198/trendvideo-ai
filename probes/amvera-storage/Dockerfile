FROM postgres:17.12-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends python3 \
    && rm -rf /var/lib/apt/lists/* && command -v stat && command -v flock
COPY --chmod=0444 probe.py /opt/probe.py
USER postgres
STOPSIGNAL SIGTERM
ENTRYPOINT ["python3", "-I", "-B", "/opt/probe.py"]
CMD ["--wait"]
