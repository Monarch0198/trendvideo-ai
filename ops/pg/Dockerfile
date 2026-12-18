FROM postgres:17.12-bookworm
COPY --chmod=0555 start.sh /opt/tv/start.sh
COPY --chmod=0444 pg_hba.conf postgres.conf /opt/tv/
RUN command -v flock && command -v mountpoint
USER postgres
STOPSIGNAL SIGINT
ENTRYPOINT ["/opt/tv/start.sh"]
CMD []
