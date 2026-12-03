class base_env extends uvm_env;
  `uvm_component_utils(base_env)
  my_cfg cfg;
  my_scoreboard sb;

  function new(string name, uvm_component parent);
    super.new(name, parent);
  endfunction

  virtual function void build_phase(uvm_phase phase);
    super.build_phase(phase);
    if (cfg.has_scoreboard)
      sb = my_scoreboard::type_id::create("sb", this);
  endfunction
endclass
