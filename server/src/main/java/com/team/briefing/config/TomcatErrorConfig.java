package com.team.briefing.config;

import com.team.briefing.web.JsonErrorReportValve;
import org.apache.catalina.core.StandardHost;
import org.springframework.boot.web.embedded.tomcat.TomcatServletWebServerFactory;
import org.springframework.boot.web.server.WebServerFactoryCustomizer;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

/**
 * Mounts {@link JsonErrorReportValve} on the embedded Tomcat Host so that errors raised
 * before Spring MVC (for example malformed URIs rejected by the HTTP parser) are rendered
 * as the unified JSON error envelope instead of Tomcat's default HTML report page.
 *
 * <p>Tomcat's {@link StandardHost} instantiates {@code errorReportValveClass} when the Host
 * starts and adds it to its pipeline. Context customizers run in
 * {@code TomcatServletWebServerFactory.prepareContext} after the context is attached to the
 * Host and before Tomcat starts, so setting the class there takes effect for the running
 * server.</p>
 */
@Configuration
public class TomcatErrorConfig {

    @Bean
    public WebServerFactoryCustomizer<TomcatServletWebServerFactory> jsonErrorReportValveCustomizer() {
        return factory -> factory.addContextCustomizers(context -> {
            if (context.getParent() instanceof StandardHost host) {
                host.setErrorReportValveClass(JsonErrorReportValve.class.getName());
            }
        });
    }
}
