class my_env extends base_env;
  `uvm_component_utils(my_env)
  my_agent agents[];

  function new(string name, uvm_component parent);
    super.new(name, parent);
  endfunction

  virtual function void build_phase(uvm_phase phase);
    super.build_phase(phase);
    agents = new[cfg.num_agents];
    for (int i = 0; i < cfg.num_agents; i++) begin
      agents[i] = my_agent::type_id::create($sformatf("agt_%0d", i), this);
      agents[i].cfg = cfg;
    end
  endfunction
endclass
